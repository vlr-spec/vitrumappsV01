import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, CornerDownRight, Download, Printer, RefreshCw, Save, X } from 'lucide-react';
import { toast, Toaster } from 'sonner';
import {
  repackingRepository,
  RepackingNumberingEntry,
  RepackingSqcQcHoldEntry,
  BottleNameItem,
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
type RepackingEntry = RepackingSqcQcHoldEntry | RepackingNumberingEntry;

const RESORTING_LOG_STORAGE_KEY = 'vitrum-sqc-qc-resorting-log-v2';

const ROMAN_SHIFT: Record<number, string> = { 1: 'I', 2: 'II', 3: 'III' };

/** Status filter starts on Pending; the UI toggle can switch to Completed. */
type StatusFilter = 'pending' | 'completed' | 'all';
/** Independent screen pagination for the three left-hand resorting logs. */
const PAGE_SIZE = 20;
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
  { label: 'M/c.', width: '4%' },
  { label: 'Date', width: '6%' },
  { label: 'Bottle Name', width: '14%' },
  { label: 'Shift', width: '3.5%' },
  { label: 'Lot', width: '4%' },
  { label: 'Pcs / Pack', width: '5.5%' },
  { label: 'Pack Type', width: '5.5%' },
  { label: 'Packs', width: '4%' },
  { label: 'Qty', width: '4.5%' },
  { label: 'Reason', width: '16.75%' },
  { label: 'Cav.', width: '6%' },
  { label: 'Resorting Date', width: '7%' },
  { label: 'OK Qty', width: '4%' },
  { label: 'Rejected', width: '4%' },
  { label: 'Balance', width: '4%' },
  { label: 'Remarks', width: '7.25%' },
];

/** NUMBERING has no Lot; its freed width goes back to Bottle Name and Reason. */
const NUMBERING_TABLE_COLUMNS: DetailColumn[] = DETAIL_TABLE_COLUMNS
  .filter((column) => column.label !== 'Lot')
  .map((column) => {
    if (column.label === 'Bottle Name') return { ...column, width: '16%' };
    if (column.label === 'Reason') return { ...column, width: '18.75%' };
    return column;
  });

/** Excel column widths keyed by the same visible labels. */
const EXPORT_COLUMN_WIDTHS: Record<string, number> = {
  'M/c.': 8,
  Date: 12,
  'Bottle Name': 22,
  Shift: 8,
  Lot: 11,
  'Pcs / Pack': 11,
  'Pack Type': 12,
  Packs: 9,
  Qty: 10,
  Reason: 30,
  'Cav.': 11,
  'Resorting Date': 15,
  'OK Qty': 10,
  Rejected: 10,
  Balance: 10,
  Remarks: 15,
};
/** Classes on the M/c. <th> header only; data cells stay plain like every other cell. */
const MC_CELL_CLASS = 'prm-mc-cell prm-mc-cell--sqc px-1 text-center whitespace-nowrap';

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
/** Inclusive ISO date range; blank bounds leave that side unfiltered. */
const matchesDateRange = (iso: string, from: string, to: string): boolean => {
  if (!from && !to) return true;
  const day = asText(iso).slice(0, 10);
  if (from && day < from) return false;
  if (to && day > to) return false;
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
  /** localStorage key: exact merged-row key plus the matrix kind prefix. */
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
  /** localStorage key: exact merged-row key plus the QC kind prefix. */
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
  mould: string;
  defects: string;
  checker: string;
  remarks: string;
}

// ─── Resorting log — UI-only state, saved to localStorage (never to the DB) ──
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
  kind: ResortingKind;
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
 * localStorage identity: the exact merged-row key plus a kind prefix so an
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
 * Stale localStorage copies must never double-count a merged detail row. Keep
 * one batch per unique row key; when copies disagree, keep the one with the
 * most saved progress rather than adding their values together.
 */
const dedupeBatches = (batches: ResortingBatch[]): ResortingBatch[] => {
  const byKey = new Map<string, ResortingBatch>();
  for (const batch of batches) {
    const key = `${batch.kind}|${batch.sourceKey}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, batch);
      continue;
    }
    if (batchProgress(batch) > batchProgress(existing)) byKey.set(key, batch);
  }
  return [...byKey.values()];
};

const batchProgress = (batch: ResortingBatch): number =>
  (batch.entries[0]?.okQty ?? 0) + (batch.entries[0]?.rejected ?? 0);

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

/** Restore locally saved sorting data, tolerating missing/corrupt storage. */
const loadStoredBatches = (): ResortingBatch[] => {
  try {
    const raw = localStorage.getItem(RESORTING_LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return dedupeBatches(parsed
      .filter((b: any) =>
        !!b &&
        typeof b.id === 'string' &&
        typeof b.sourceKey === 'string' &&
        typeof b.originDate === 'string' &&
        typeof b.bottleName === 'string' &&
        typeof b.initialHold === 'number' &&
        Array.isArray(b.entries)
      )
      .map((b) => {
        const kind: ResortingKind =
          b.kind === 'qc' || b.kind === 'numbering' ? b.kind : 'sqc';
        // Batches saved before the split were SQC log entries; prefix their old
        // source keys so revisiting a date does not seed a duplicate batch.
        const sourceKey =
          b.kind === 'sqc' || b.kind === 'qc' || b.kind === 'numbering'
            ? b.sourceKey
            : `sqc|${b.sourceKey}`;
        const inferred = legacyBatchFields(sourceKey);
        const hold = Math.max(0, asNum(b.initialHold));
        const entries = b.entries
          .filter((e: any) => e && typeof e.id === 'string')
          .map((e: any) => ({
            id: e.id as string,
            date: typeof e.date === 'string' ? e.date : '',
            okQty: Math.max(0, asNum(e.okQty)),
            rejected: Math.max(0, asNum(e.rejected)),
          }));
        // Older logs could hold several follow-up entries. One detail row now
        // owns all sorting progress, so collapse them into one dated entry and
        // cap the totals at the batch's merged Pack count.
        const okQty = Math.min(hold, entries.reduce((sum: number, e: any) => sum + e.okQty, 0));
        const rejected = Math.min(
          Math.max(0, hold - okQty),
          entries.reduce((sum: number, e: any) => sum + e.rejected, 0)
        );
        return {
          ...b,
          kind,
          sourceKey,
          jobId: typeof b.jobId === 'string' ? b.jobId : '',
          originDate: b.originDate,
          machineNo: (MACHINE_NUMBERS.includes(asNum(b.machineNo) as MachineNo)
            ? asNum(b.machineNo) : inferred.machineNo) as MachineNo,
          bottleName: b.bottleName || inferred.bottleName,
          lotNo: typeof b.lotNo === 'string' ? b.lotNo : inferred.lotNo,
          shift: Number(b.shift) || inferred.shift,
          initialHold: hold,
          entries: [{
            id: entries[0]?.id ?? logId('entry'),
            date: b.originDate || entries[0]?.date || '',
            okQty,
            rejected,
          }],
        } as ResortingBatch;
      }));
  } catch {
    return [];
  }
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
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 20px;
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

/* ── Classic bordered grid ───────────────────────────────────────────────── */
.prm-grid { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 11px; line-height: 1.25; color: #000000; }
.prm-grid th, .prm-grid td {
  border: 1px solid #000000; padding: 5px 4px; text-align: center; vertical-align: middle;
  overflow: hidden; word-break: break-word;
}
.prm-grid th { font-weight: 700; background: #f8fafc; }
.prm-grid-title {
  font-family: Georgia, "Times New Roman", serif; font-size: 16px; font-weight: 700;
  letter-spacing: 0.5px; padding: 9px 4px !important; background: #ffffff !important;
}
.prm-title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; }
.prm-title-spacer, .prm-header-date { flex: 0 0 130px; }
.prm-title-text { flex: 1 1 auto; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.prm-header-date {
  font-family: inherit; font-size: 11px; font-weight: 700; letter-spacing: 0;
  color: #000000; text-align: right; white-space: nowrap;
}
.prm-grid-group { font-weight: 700; }
.prm-mc-cell { font-weight: 700; background: #f8fafc; white-space: nowrap; }
.prm-name-cell { text-align: left !important; padding-left: 7px !important; }
.prm-job-id { margin-left: 4px; color: #475569; font-size: 9px; font-weight: 600; white-space: nowrap; }
.prm-total-row td { font-weight: 700; background: #f8fafc; }
.prm-grid--sqc th { background: #d6e4ff; }
.prm-grid--sqc .prm-grid-title { background: #d6e4ff !important; }
.prm-grid-code { font-weight: 700; }
.prm-mc-cell--sqc { background: #d6e4ff; }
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
.prm-grid--sqc .prm-mc-cell {
  padding-left: 4px !important;
  padding-right: 4px !important;
  text-align: center !important;
  white-space: nowrap;
}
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
.prm-date-value svg { flex: 0 0 auto; width: 11px; height: 11px; opacity: 0.4; }
.prm-date-value:hover svg { opacity: 1; }
.prm-date-clear {
  position: absolute; right: -8px; top: 50%; transform: translateY(-50%);
  padding: 0 1px; border: 0; background: transparent;
  color: #94a3b8; font-family: inherit; font-size: 10px; line-height: 1;
  cursor: pointer; opacity: 0;
}
.prm-date-value-wrap:hover .prm-date-clear { opacity: 1; }
.prm-date-clear:hover { color: #b91c1c; }
/* Compact custom calendar: absolutely positioned so the row never grows. */
.prm-date-popover {
  position: absolute; top: calc(100% - 1px); left: 50%; transform: translateX(-50%);
  z-index: 30; width: 168px; padding: 5px; box-sizing: border-box;
  background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.18);
  font-size: 10px; line-height: 1.1; color: #0f172a; text-align: center;
}
.prm-date-pop-head {
  display: flex; align-items: center; justify-content: space-between; gap: 2px;
  margin-bottom: 3px;
}
.prm-date-nav {
  padding: 0 3px; border: 0; background: transparent;
  color: #1d4ed8; font-family: inherit; font-size: 11px; font-weight: 700; line-height: 1;
  cursor: pointer; border-radius: 3px;
}
.prm-date-nav:hover { background: #eff6ff; }
.prm-date-month { font-size: 10px; font-weight: 700; white-space: nowrap; }
.prm-date-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 1px; }
.prm-date-dow { color: #64748b; font-size: 9px; font-weight: 700; }
.prm-date-day {
  padding: 2px 0; border: 0; border-radius: 3px; background: transparent;
  color: #0f172a; font-family: inherit; font-size: 10px; font-weight: 600; line-height: 1;
  cursor: pointer;
}
.prm-date-day:hover { background: #dbeafe; color: #1d4ed8; }
.prm-date-day--selected, .prm-date-day--selected:hover { background: #2563eb; color: #ffffff; }
.prm-date-day--blank { visibility: hidden; }
/* Linked continuation rows for balance carried into the next resorting date. */
.prm-continuation-row td { background: #eaf3ff !important; }
.prm-continuation-row td:first-child {
  padding-left: 10px !important;
  box-shadow: inset 3px 0 0 #60a5fa;
}
.prm-continuation-row .prm-date-cell { padding-left: 10px !important; }
.prm-continuation-marker {
  display: inline-flex; align-items: center; gap: 2px;
  color: #1a56db; white-space: nowrap;
}
.prm-continuation-marker svg { flex: 0 0 auto; width: 12px; height: 12px; }
.prm-date-text { display: inline-flex; align-items: center; gap: 1px; white-space: nowrap; }
.prm-date-arrow { flex: 0 0 auto; width: 10px; height: 10px; color: #000000; }
/* Subtle grey separator only between consecutive M/c. groups (h-2.5). */
.prm-grid--sqc .prm-mc-spacer td {
  height: 10px;
  padding: 0 !important;
  border-top: 1px solid #cbd5e1 !important;
  border-bottom: 1px solid #cbd5e1 !important;
  border-left: 1px solid #cbd5e1;
  border-right: 1px solid #cbd5e1;
  background: #e2e8f0 !important;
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

/* ── Sub-table on the SQC sheet ──────────────────────────────────────────── */
.prm-subtable { width: 100%; border-collapse: collapse; table-layout: fixed; margin-top: 18px; font-size: 14px; color: #000000; }
.prm-subtable th, .prm-subtable td { border: 1px solid #000000; padding: 6px 8px; text-align: left; vertical-align: middle; font-size: 14px; font-weight: 700; color: #000000; }
.prm-subtable th { background: #dce6f1; font-weight: 700; }
.prm-subtable-note td { font-size: 14px; }
.prm-subtable-notes td { height: 30px; }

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

/* ── Print: one compact landscape page for the active detail sheet ───────── */
@media print {
  @page { size: landscape; margin: 6mm; }
  .prm-root { padding: 0 !important; max-width: none !important; margin: 0 !important; }
  .prm-toolbar, .prm-status, .prm-sheet-caption, .prm-filter-bar, .prm-date-popover,
  .prm-date-clear, .prm-date-value svg { display: none !important; }
  .prm-sheet {
    border: 0 !important; border-radius: 0 !important; box-shadow: none !important;
    padding: 0 !important; zoom: 0.82;
    break-inside: avoid; page-break-inside: avoid;
  }
  .prm-report-left {
    display: block !important; width: 100% !important; max-width: 100% !important;
    break-inside: avoid; page-break-inside: avoid;
  }
  .prm-report-left > .prm-grid {
    width: 100% !important; max-width: 100% !important;
    break-inside: avoid; page-break-inside: avoid;
  }
  .prm-grid, .prm-subtable { font-size: 9px !important; line-height: 1.1 !important; color: #000000 !important; }
  .prm-grid th, .prm-grid td, .prm-subtable th, .prm-subtable td {
    color: #000000 !important;
    font-weight: 700 !important;
    font-size: 9px !important;
    border-color: #000000 !important;
    padding: 1px 2px !important;
  }
  .prm-grid--sqc th, .prm-grid--sqc td { border-color: #cbd5e1 !important; }
  .prm-grid th.prm-grid-title { font-size: 11px !important; }
  .prm-title-spacer, .prm-header-date { flex-basis: 100px; }
  .prm-grid--sqc .prm-mc-spacer td { height: 6px !important; }
  .prm-grid tr, .prm-subtable tr { break-inside: avoid; page-break-inside: avoid; }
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
 * empty Lot slot and a distinct `numbering|` localStorage prefix.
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
        mould,
        defects: dedupe(defects),
        checker: asText(entry.checker_name),
        remarks: remark,
      };
      rows.push(group);
    }
    group.packs += asNum(entry.cartons);
    group.qty += entryQty(entry);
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

/** One localStorage batch per merged detail row, clamped to its combined packs. */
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

/** UI-only progress for one linked continuation row (never persisted to DB). */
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
  title: string;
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
  note?: string;
}> = ({
  kind, matrixLabel, title, rows, totals, allMachines,
  defectCategoryByName, canEdit, progressFor, onProgressChange,
  resortingDateFor, datePickerOpenFor, onToggleDatePicker,
  onClearResortingDate, dateDraft, onDateDraftChange,
  onPickResortingDate, onCommitResortingDate, onCloseDatePicker,
  emptyMessage, note,
}) => {
  const columns = kind === 'numbering' ? NUMBERING_TABLE_COLUMNS : DETAIL_TABLE_COLUMNS;
  const columnCount = columns.length;
  const showLot = kind !== 'numbering';
  const nowrapHeaders = new Set([
    'M/c.', 'Date', 'Shift', 'Lot', 'Pcs / Pack', 'Pack Type',
    'Packs', 'Qty', 'Cav.', 'Resorting Date', 'OK Qty', 'Rejected', 'Balance',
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
      <tr>
        <th className="prm-grid-title bg-[#D6E4FF] text-black font-bold border-black" colSpan={columnCount}>
          <div className="prm-title-row">
            <span className="prm-title-spacer" aria-hidden="true" />
            <span className="prm-title-text">{title}</span>
            <span className="prm-header-date">Date : {todayDisplayDate()}</span>
          </div>
        </th>
      </tr>
      <tr className="prm-grid-group">
        {columns.map((column) => (
          <th
            key={column.label}
            className={`bg-[#D6E4FF] text-black font-bold border-black${
              column.label === 'M/c.' ? ` ${MC_CELL_CLASS}` : ''
            }${nowrapHeaders.has(column.label) ? ' whitespace-nowrap' : ''}`}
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
              const effectiveDate = pickedDate || row.productionDate;
              const jobId = row.isChild ? '' : jobIdForDisplay(row);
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
                  <CalendarDays size={11} />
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
                  <td className="px-1 text-center whitespace-nowrap">
                    {row.isChild ? (
                      <span className="prm-continuation-marker">
                        <CornerDownRight size={12} strokeWidth={2.5} aria-hidden="true" />
                        {block.machineNo}
                      </span>
                    ) : block.machineNo}
                  </td>
                  <td className="prm-date-cell">
                    {!row.isChild && (
                      <span className="prm-production-date">{formatEntryDate(row.productionDate)}</span>
                    )}
                  </td>
                  <td className="prm-name-cell">
                    {row.isChild ? '' : (
                      <>
                        {row.bottleName}
                        {jobId && <span className="prm-job-id"> ({jobId})</span>}
                      </>
                    )}
                  </td>
                  <td>{!row.isChild && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : ''}</td>
                  {showLot && <td>{row.isChild ? '' : blankOr(row.lotNo)}</td>}
                  <td>{!row.isChild && row.pcsPerPack > 0 ? row.pcsPerPack : ''}</td>
                  <td>{row.isChild ? '' : row.packType || '—'}</td>
                  <td>{!row.isChild && row.packs > 0 ? row.packs : ''}</td>
                  <td>{!row.isChild && row.qty > 0 ? row.qty : ''}</td>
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
      <tr className="prm-total-row">
        <td className="prm-name-cell" colSpan={3}>Total</td>
        {showLot ? (
          <><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></>
        ) : (
          <><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></>
        )}
        <td>{totals.qty > 0 ? totals.qty : ''}</td>
        <td colSpan={3}>&nbsp;</td>
        <td>{totals.ok > 0 ? totals.ok : ''}</td>
        <td>{totals.rejected > 0 ? totals.rejected : ''}</td>
        <td>{totals.balance > 0 ? totals.balance : ''}</td>
        <td />
      </tr>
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
  /** Completed mode always starts with the last 30 days; Pending ignores dates. */
  const handleStatusFilterChange = (value: StatusFilter) => {
    setStatusFilter(value);
    if (value === 'completed') {
      setFromDate(isoDateDaysAgo(30));
      setToDate(todayIsoDate());
    } else {
      setFromDate('');
      setToDate('');
    }
  };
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
  // Resorting log is local UI state, restored from localStorage on mount.
  const [resortingBatches, setResortingBatches] = useState<ResortingBatch[]>(loadStoredBatches);
  /** Active header tab; also tells Export Excel which matrix is active. */
  const [selectedLog, setSelectedLog] = useState<ResortingSelection>({
    kind: 'sqc', date: '', bottleName: '',
  });
  /** Defect master is still used to colour the inline Reason badges. */
  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);

  // ── UI-only multi-day resorting state (never written to the database) ────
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

    repackingRepository.getAllRepackingData()
      .then(({ numbering, sqc, bottleNames: names }) => {
        if (!active) return;
        setEntries(Array.isArray(sqc) ? sqc : []);
        setNumberingEntries(Array.isArray(numbering) ? numbering : []);
        setBottleNames(Array.isArray(names) ? names : []);
        setAllDataLoaded(true);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to load resorting report data:', err);
        setEntries([]);
        setNumberingEntries([]);
        setLoadError('Could not load saved NUMBERING / SQC / QC HOLD entries.');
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

  /** Exact merged-row lookup plus legacy identity indexes for cache migration. */
  const detailBySourceKey = useMemo(
    () => new Map(allDetailRows.map((row) => [row.sourceKey, row])),
    [allDetailRows]
  );
  const legacyDetailIndex = useMemo(() => {
    const strict = new Map<string, ResortingDetailRow[]>();
    const loose = new Map<string, ResortingDetailRow[]>();
    const push = (map: Map<string, ResortingDetailRow[]>, key: string, row: ResortingDetailRow) => {
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    };
    for (const row of allDetailRows) {
      push(strict, `${row.kind}|${row.productionDate}|${row.machineNo}|${row.bottleName.toLowerCase()}|${row.shift}|${row.lotNo.toLowerCase()}`, row);
      push(loose, `${row.kind}|${row.productionDate}|${row.bottleName.toLowerCase()}`, row);
    }
    return { strict, loose };
  }, [allDetailRows]);

  // Category lookup comes from the DB master so inline Reason badges keep their
  // category colours; the separate breakdown legend is intentionally removed.
  const defectCategoryByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of defectGroups) {
      for (const name of group.items) map.set(name.toLowerCase(), group.group);
    }
    return map;
  }, [defectGroups]);

  // One cached batch per merged detail row. Stale per-entry batches are folded
  // into the merged row they now belong to, without ever double-counting.
  useEffect(() => {
    if (loading || loadError || !allDataLoaded) return;
    setResortingBatches((prev) => {
      const bySourceKey = new Map<string, ResortingBatch>();
      const keep = (batch: ResortingBatch) => {
        const key = `${batch.kind}|${batch.sourceKey}`;
        const existing = bySourceKey.get(key);
        if (!existing || batchProgress(batch) > batchProgress(existing)) {
          bySourceKey.set(key, batch);
        }
      };
      const moveProgress = (details: ResortingDetailRow[], okQty: number, rejected: number) => {
        details.forEach((detail, idx) => keep(makeDetailBatch(
          detail,
          idx === 0 ? okQty : 0,
          idx === 0 ? rejected : 0
        )));
      };

      for (const batch of dedupeBatches(prev)) {
        const okQty = batch.entries[0]?.okQty ?? 0;
        const rejected = batch.entries[0]?.rejected ?? 0;
        const detail = detailBySourceKey.get(batch.sourceKey);
        if (detail) {
          keep(makeDetailBatch(detail, okQty, rejected));
          continue;
        }
        // Legacy keys carried job_id / pcs_per_pack / entry ids. Re-attach their
        // progress using the stable visible identity of the new merged row.
        const strictKey = `${batch.kind}|${batch.originDate}|${batch.machineNo}|${batch.bottleName.toLowerCase()}|${batch.shift}|${batch.lotNo.toLowerCase()}`;
        const looseKey = `${batch.kind}|${batch.originDate}|${batch.bottleName.toLowerCase()}`;
        const candidates =
          legacyDetailIndex.strict.get(strictKey) ?? legacyDetailIndex.loose.get(looseKey) ?? [];
        if (candidates.length > 0) {
          moveProgress(candidates, okQty, rejected);
        }
      }
      for (const detail of allDetailRows) keep(makeDetailBatch(detail));
      return [...bySourceKey.values()];
    });
  }, [allDataLoaded, allDetailRows, detailBySourceKey, legacyDetailIndex, loading, loadError]);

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

  /** Same pack-based clamp as the report rows, applied to UI-only child rows. */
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
      rows.push({ ...base, uiId: base.sourceKey, isChild: false, depth: 0 });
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

  /** Excel exports the same merged detail rows as the sheet, status-filtered. */
  const sqcReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'sqc' &&
      (statusFilter !== 'completed' || matchesDateRange(row.productionDate, fromDate, toDate)) &&
      matchesStatus(reportProgressFor(row.sourceKey, row.packs).balance, statusFilter)
    ),
    [allDetailRows, reportBatchBySourceKey, statusFilter, fromDate, toDate]
  );
  const qcReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'qc' &&
      (statusFilter !== 'completed' || matchesDateRange(row.productionDate, fromDate, toDate)) &&
      matchesStatus(reportProgressFor(row.sourceKey, row.packs).balance, statusFilter)
    ),
    [allDetailRows, reportBatchBySourceKey, statusFilter, fromDate, toDate]
  );
  const numberingReportRows = useMemo(
    () => allDetailRows.filter((row) =>
      row.kind === 'numbering' &&
      (statusFilter !== 'completed' || matchesDateRange(row.productionDate, fromDate, toDate)) &&
      matchesStatus(reportProgressFor(row.sourceKey, row.packs).balance, statusFilter)
    ),
    [allDetailRows, reportBatchBySourceKey, statusFilter, fromDate, toDate]
  );

  // The active tab's full report: every status-filtered merged row across all
  // dates. These base arrays feed Export Excel; the grid adds UI-only children.
  const sqcDetailRows = sqcReportRows;
  const qcDetailRows = qcReportRows;
  const numberingDetailRows = numberingReportRows;

  /** Pack-based totals for every merged row shown in the active full report. */
  const totalsForRows = (rows: ResortingDetailRow[]): KindTotals => {
    const totals: KindTotals = { qty: 0, ok: 0, rejected: 0, balance: 0 };
    for (const row of rows) {
      totals.qty += row.qty;
      if (row.packs <= 0) continue;
      const progress = reportProgressFor(row.sourceKey, row.packs);
      totals.ok += progress.okQty;
      totals.rejected += progress.rejected;
      totals.balance += progress.balance;
    }
    return totals;
  };
  const detailTotalsByKind = useMemo<Record<ResortingKind, KindTotals>>(() => ({
    sqc: totalsForRows(sqcDetailRows),
    qc: totalsForRows(qcDetailRows),
    numbering: totalsForRows(numberingDetailRows),
  }), [sqcDetailRows, qcDetailRows, numberingDetailRows, reportBatchBySourceKey]);

  // What the sheet actually renders: base rows plus their linked continuations.
  const sqcView = buildReportView(sqcDetailRows);
  const qcView = buildReportView(qcDetailRows);
  const numberingView = buildReportView(numberingDetailRows);

  const displayProgressFor = (row: DisplayDetailRow, holdPacks: number): ProgressSnapshot =>
    row.isChild
      ? childProgressFor(row.uiId, holdPacks)
      : reportProgressFor(row.sourceKey, holdPacks);

  const handleDisplayProgressChange = (
    row: DisplayDetailRow,
    field: 'okQty' | 'rejected',
    value: string
  ) => {
    if (row.isChild) {
      if (!canEdit) return;
      const current = childProgressById[row.uiId] ?? { okQty: 0, rejected: 0 };
      const nextOk = field === 'okQty' ? Math.max(0, asNum(value)) : current.okQty;
      const nextRejected = field === 'rejected' ? Math.max(0, asNum(value)) : current.rejected;
      if (nextOk + nextRejected > row.packs) {
        toast.error(`OK Qty + Rejected cannot exceed the pack count of ${row.packs}.`, { duration: 1800 });
        return;
      }
      setChildProgressById((prev) => ({
        ...prev,
        [row.uiId]: { okQty: nextOk, rejected: nextRejected },
      }));
      return;
    }
    updateReportProgress(
      row.kind, row.sourceKey, row.productionDate, row.bottleName,
      row.lotNo, row.packs, field, value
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
    setOpenDateUiId(null);
  };

  const pickResortingDate = (day: number) => {
    if (!canEdit || !openDateUiId || !dateDraft) return;
    setResortingDateByUiId((prev) => ({
      ...prev,
      [openDateUiId]: isoFromDraft({ ...dateDraft, day }),
    }));
    setOpenDateUiId(null);
  };

  const clearResortingDate = (uiId: string) => {
    if (!canEdit) return;
    setResortingDateByUiId((prev) => {
      const next = { ...prev };
      delete next[uiId];
      return next;
    });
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
    setRefreshKey((key) => key + 1);
  };

  const handleSave = () => {
    if (!canEdit) return;
    try {
      localStorage.setItem(RESORTING_LOG_STORAGE_KEY, JSON.stringify(resortingBatches));
      const sqcCount = resortingBatches.filter((batch) => batch.kind === 'sqc').length;
      const qcCount = resortingBatches.filter((batch) => batch.kind === 'qc').length;
      const numberingCount = resortingBatches.filter((batch) => batch.kind === 'numbering').length;
      toast.success(
        `Resorting logs saved — ${sqcCount} SQC / ${qcCount} QC hold / ${numberingCount} numbering batch${sqcCount + qcCount + numberingCount === 1 ? '' : 'es'}.`,
        { duration: 2500 }
      );
    } catch (err) {
      console.error('Failed to save resorting log:', err);
      toast.error('Could not save the resorting log. Please try again.');
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
      const workbook = new ExcelJS.Workbook();
      // Bold, pure-black typography with the application's blue header tint.
      const tableFont = { bold: true, size: 11, color: { argb: 'FF000000' } };
      const border = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' },
      };
      const headerFill = {
        type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6E4FF' },
      };
      const separatorFill = {
        type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' },
      };
      const separatorBorder = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      const styleData = (row: any) => row.eachCell((cell: any) => {
        cell.font = { ...tableFont };
        cell.border = border;
      });
      const styleHeader = (row: any) => {
        row.font = { ...tableFont };
        row.eachCell((cell: any) => {
          cell.fill = headerFill;
          cell.border = border;
        });
      };
      const excelText = (value: string | number | null | undefined): string =>
        value === null || value === undefined ? '' : String(value);
      const excelNumber = (value: number): number | '' => (value > 0 ? value : '');

      // Only the active right-hand matrix is exported; no sidebar log blocks.
      const activeKind: ResortingKind = selectedLog?.kind ?? 'sqc';
      const sheetMeta: Record<ResortingKind, {
        sheet: string;
        title: string;
        file: string;
        rows: ResortingDetailRow[];
      }> = {
        sqc: {
          sheet: 'SQC',
          title: 'REPORT OF NON CONFORMING MATERIALS (SQC)',
          file: 'SQC',
          rows: sqcDetailRows,
        },
        qc: {
          sheet: 'QC HOLD',
          title: 'REPORT OF QC HOLD MATERIALS (QC HOLD)',
          file: 'QC_HOLD',
          rows: qcDetailRows,
        },
        numbering: {
          sheet: 'NUMBERING',
          title: 'REPORT OF NUMBERING MATERIALS (NUMBERING)',
          file: 'NUMBERING',
          rows: numberingDetailRows,
        },
      };
      const meta = sheetMeta[activeKind];
      const rows = meta.rows;
      const totals = detailTotalsByKind[activeKind];
      const exportColumns = activeKind === 'numbering'
        ? NUMBERING_TABLE_COLUMNS
        : DETAIL_TABLE_COLUMNS;
      const columnCount = exportColumns.length;
      const showLot = activeKind !== 'numbering';
      const sheet = workbook.addWorksheet(meta.sheet);

      // Main title bar with the current date; no secondary description row.
      const titleEnd = columnCount - 3;
      sheet.mergeCells(1, 1, 1, titleEnd);
      sheet.mergeCells(1, titleEnd + 1, 1, columnCount);
      const titleCell = sheet.getCell(1, 1);
      titleCell.value = meta.title;
      titleCell.font = { bold: true, size: 14, name: 'Times New Roman' };
      titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
      const dateCell = sheet.getCell(1, titleEnd + 1);
      dateCell.value = `Date : ${todayDisplayDate()}`;
      dateCell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
      dateCell.alignment = { horizontal: 'right', vertical: 'middle' };
      for (let col = 1; col <= columnCount; col += 1) sheet.getCell(1, col).fill = headerFill;

      styleHeader(sheet.addRow(exportColumns.map((column) => column.label)));
      for (const machineNo of allMachines) {
        const machineRows = rows.filter((row) => row.machineNo === machineNo);
        if (machineRows.length === 0) continue;
        machineRows.forEach((row) => {
          const isActive = row.packs > 0;
          const progress = isActive
            ? reportProgressFor(row.sourceKey, row.packs)
            : { okQty: 0, rejected: 0, balance: 0 };
          const data: (string | number)[] = [
            machineNo,
            formatEntryDate(row.productionDate),
            bottleNameWithJobId(row),
            row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : '',
          ];
          if (showLot) data.push(excelText(row.lotNo));
          data.push(
            row.pcsPerPack > 0 ? row.pcsPerPack : '',
            excelText(row.packType),
            row.packs > 0 ? row.packs : '',
            excelNumber(row.qty),
            row.reason,
            row.cav,
            formatEntryDate(resortingDateByUiId[row.sourceKey] || row.productionDate),
            isActive ? excelNumber(progress.okQty) : '',
            isActive ? excelNumber(progress.rejected) : '',
            isActive ? excelNumber(progress.balance) : '',
            row.notes
          );
          styleData(sheet.addRow(data));
        });
        // Subtle grey separator between M/c. blocks, matching the on-screen grid.
        const spacer = sheet.addRow([]);
        spacer.height = 8;
        for (let col = 1; col <= columnCount; col += 1) {
          spacer.getCell(col).fill = separatorFill;
          spacer.getCell(col).border = separatorBorder;
        }
      }
      const totalData: (string | number)[] = ['', '', 'Total'];
      for (let i = 0; i < (showLot ? 5 : 4); i += 1) totalData.push('');
      totalData.push(
        excelNumber(totals.qty),
        '', '', '',
        excelNumber(totals.ok),
        excelNumber(totals.rejected),
        excelNumber(totals.balance),
        ''
      );
      styleData(sheet.addRow(totalData));
      if (activeKind === 'qc') {
        // Note is a bordered row attached directly to the bottom of the table.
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
      sheet.pageSetup = {
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 1,
        paperSize: 9,
        margins: { left: 0.2, right: 0.2, top: 0.25, bottom: 0.25, header: 0, footer: 0 },
      };
      sheet.properties.pageSetUpPr = { fitToPage: true };
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Resorting_${meta.file}_${(selectedLog?.date || 'all').replace(/-/g, '')}.xlsx`;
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
            ['sqc', 'SQC - RESORTING LOG'],
            ['qc', 'QC HOLD - RESORTING LOG'],
            ['numbering', 'NUMBERING - RESORTING LOG'],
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
            disabled={!canEdit}
          >
            <Save /> Save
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

      {/* ── Full-width NUMBERING / SQC / QC HOLD report sheet ────────────── */}
      <div className="prm-sheet">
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

        <div className="prm-report-left w-full min-w-0">
              {selectedLog?.kind === 'sqc' && (
                <DetailTable
                  kind="sqc"
                  matrixLabel="SQC"
                  title="REPORT OF NON CONFORMING MATERIALS (SQC)"
                  rows={sqcView.rows}
                  totals={sqcView.totals}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={canEdit}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No SQC records match the selected filters."
                />
              )}
              {selectedLog?.kind === 'qc' && (
                <DetailTable
                  kind="qc"
                  matrixLabel="QC HOLD"
                  title="REPORT OF QC HOLD MATERIALS (QC HOLD)"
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
                />
              )}
              {selectedLog?.kind === 'numbering' && (
                <DetailTable
                  kind="numbering"
                  matrixLabel="NUMBERING"
                  title="REPORT OF NUMBERING MATERIALS (NUMBERING)"
                  rows={numberingView.rows}
                  totals={numberingView.totals}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={canEdit}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No NUMBERING records match the selected filters."
                />
              )}
        </div>
      </div>
    </div>
  );
};
