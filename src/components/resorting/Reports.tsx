import React, { useMemo } from 'react';
import { toast } from 'sonner';
import { ResortingLogRecord } from '../../services/repackingRepository';
import { styleForDefectCategory } from '../../utils/defectCategories';

export const MACHINE_NUMBERS = [1, 2, 3, 4] as const;
export type MachineNo = (typeof MACHINE_NUMBERS)[number];
export type ResortingKind = 'sqc' | 'qc' | 'numbering';
export const ROMAN_SHIFT: Record<number, string> = { 1: 'I', 2: 'II', 3: 'III' };

export const asNum = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const asText = (v: unknown): string => (v == null ? '' : String(v).trim());

export const blankOr = (value: string | number | null | undefined): string =>
  value === null || value === undefined || value === '' ? '' : String(value);

export const dedupe = (values: string[]): string => {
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

export const dedupeById = <T extends { id: string }>(rows: T[]): T[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
};

export const isPersistedInputRow = (row: { dbId?: unknown }): boolean =>
  row.dbId !== undefined && row.dbId !== null && String(row.dbId) !== '';

export const toDisplayDate = (iso: string): string => {
  const normalized = normalizeIsoDate(iso);
  if (normalized) {
    const [y, m, d] = normalized.split('-');
    return `${d}.${m}.${y}`;
  }
  const [y, m, d] = asText(iso).split('-');
  return `${d || '00'}.${m || '00'}.${y || '0000'}`;
};

export const isValidIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

export const normalizeIsoDate = (value: unknown): string => {
  const raw = asText(value);
  if (!raw) return '';
  const parts = parseLocalDayParts(raw);
  if (!parts) return '';
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
};

export const localIsoDate = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

export const todayIsoDate = (): string => localIsoDate(new Date());

export interface LocalDayParts {
  year: number;
  month: number;
  day: number;
}

export const parseLocalDayParts = (value: string): LocalDayParts | null => {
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

export const localDayStart = (parts: LocalDayParts): number =>
  new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).getTime();

export const localDayEnd = (parts: LocalDayParts): number =>
  new Date(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999).getTime();

export const matchesDateRange = (value: string, from: string, to: string): boolean => {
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

export const normalizedDateMs = (value: string): number | null => {
  const parts = parseLocalDayParts(value);
  return parts ? localDayStart(parts) : null;
};

export interface MergedGroupRow {
  key: string;
  sourceKey: string;
  productionDate: string;
  machineNo: MachineNo;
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
  isZero: boolean;
}

export interface QcHoldGroupRow {
  key: string;
  sourceKey: string;
  productionDate: string;
  machineNo: MachineNo;
  jobId: string;
  jobName: string;
  shift: number;
  lotNo: string;
  pcsPerPack: number;
  packType: string;
  packs: number;
  qty: number;
  looseBottles: number;
  mould: string;
  section: string;
  defects: string;
  checker: string;
  remarks: string;
}

export interface ResortingDetailRow {
  key: string;
  kind: ResortingKind;
  sourceKey: string;
  machineNo: MachineNo;
  productionDate: string;
  jobId: string;
  bottleName: string;
  shift: number;
  lotNo: string;
  pcsPerPack: number;
  packType: string;
  packs: number;
  qty: number;
  looseBottles: number;
  reason: string;
  cav: string;
  section: string;
  notes: string;
}

export interface ProgressSnapshot {
  okQty: number;
  rejected: number;
  balance: number;
}

export interface ChildProgressState {
  okQty: number;
  rejected: number;
}

export interface InputContinuationState {
  dbId?: number | string;
  date: string;
  okQty: number;
  rejected: number;
  remarks: string;
}

export interface PdiDisposalInputRow {
  id: string;
  dbId?: unknown;
  date: string;
  batchId: string;
  bottleName: string;
  packSize: string;
  packType: string;
  cartons: string;
  defect: string;
  resortingDate: string;
  okQty: string;
  rejected: string;
}

export interface InputContinuationChainRow {
  depth: number;
  openingCartons: number;
  date: string;
  okQty: number;
  rejected: number;
}

export interface ResortingBatchProgressSource {
  sourceKey: string;
  entries: Array<{ okQty: number; rejected: number }>;
}

export const detailRowFromSqcGroup = (group: MergedGroupRow): ResortingDetailRow => ({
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
  section: group.sec,
  notes: group.remarks,
});

export const detailRowFromQcGroup = (group: QcHoldGroupRow): ResortingDetailRow => ({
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
  section: group.section,
  notes: group.remarks,
});

export const detailRowFromNumberingGroup = (group: MergedGroupRow): ResortingDetailRow => ({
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
  section: group.sec,
  notes: group.remarks,
});

export const jobIdForDisplay = (row: Pick<ResortingDetailRow, 'jobId' | 'bottleName'>): string => {
  const id = asText(row.jobId).trim();
  return id && id.toLowerCase() !== row.bottleName.trim().toLowerCase() ? id : '';
};

export const bottleNameWithJobId = (row: Pick<ResortingDetailRow, 'jobId' | 'bottleName'>): string => {
  const id = jobIdForDisplay(row);
  return id ? `${row.bottleName} (${id})` : row.bottleName;
};

export const DefectTags: React.FC<{
  value: string;
  categoryByName: Map<string, string>;
}> = ({ value, categoryByName }) => {
  const names = value.split(',').map((n) => asText(n)).filter(Boolean);
  if (names.length === 0) return null;
  return (
    <span
      className="prm-defect-tags"
      style={{
        display: 'inline-flex',
        flexWrap: 'wrap',
        gap: '2px 4px',
        alignItems: 'center',
        verticalAlign: 'middle',
        lineHeight: 1.15,
      }}
    >
      {names.map((name, idx) => {
        const category = categoryByName.get(name.toLowerCase());
        const s = styleForDefectCategory(category);
        return (
          <span
            key={`${name}-${idx}`}
            title={category || undefined}
            style={{
              display: 'inline-block',
              padding: '0 3px',
              borderRadius: '3px',
              backgroundColor: s.bg,
              color: s.color,
              border: `1px solid ${s.border}`,
              lineHeight: 1.15,
              fontSize: '0.92em',
              whiteSpace: 'normal',
              overflowWrap: 'anywhere',
            }}
          >
            {name}
          </span>
        );
      })}
    </span>
  );
};

export type ReportSubTab = 'sqc_qc' | 'daily_numbering' | 'disposal' | 'disposal_numbering';

export interface QaF10BottleGroup {
  bottleKey: string;
  rows: MergedGroupRow[];
}

export interface DisposalReportRow {
  key: string;
  sr: number;
  date: string;
  item: string;
  sqcStock: string;
  packType: string;
  pcsPerPack: number;
  totalBox: number;
  totalQty: number;
  okBox: number;
  okQty: number;
  rejBox: number;
  rejQty: number;
  completedCartons: number;
  rejPct: number;
  defects: string;
}

export interface DisposalSessionInput {
  key: string;
  date: string;
  opening: number;
  okBox: number;
  rejBox: number;
}

export interface NumberingReportBottleRow {
  key: string;
  bottleName: string;
  pcsPerPack: number;
  defect: string;
  openingBalancePack: number;
  openingBalanceQty: number;
  shift1Pack: number;
  shift1Qty: number;
  shift2Pack: number;
  shift2Qty: number;
  shift3Pack: number;
  shift3Qty: number;
  totalPack: number;
  totalQty: number;
  prevBalancePack: number;
  prevBalanceQty: number;
  todayOkPack: number;
  todayOkQty: number;
  todayRejPack: number;
  todayRejQty: number;
  completedPack: number;
  rejPct: number | null;
  cummBalanceQty: number;
  isFallback?: boolean;
}

export interface NumberingReportMachineData {
  bottleRows: NumberingReportBottleRow[];
}

export interface NumberingReportTotals {
  shift1Pack: number;
  shift1Qty: number;
  shift2Pack: number;
  shift2Qty: number;
  shift3Pack: number;
  shift3Qty: number;
  totalPack: number;
  totalQty: number;
  prevBalancePack: number;
  prevBalanceQty: number;
  todayOkPack: number;
  todayOkQty: number;
  todayRejPack: number;
  todayRejQty: number;
  openingBalancePack: number;
  openingBalanceQty: number;
  completedPack: number;
  rejPct: number | null;
  cummBalanceQty: number;
}

export const QAF10_COLUMNS: ReadonlyArray<{ label: string; width: string }> = [
  { label: 'M/c.', width: '5.5%' },
  { label: 'Bottle Name', width: '16%' },
  { label: 'Shift', width: '4.5%' },
  { label: 'Lot', width: '5.5%' },
  { label: 'Pcs / Pack', width: '6.5%' },
  { label: 'Packs', width: '5.5%' },
  { label: 'Qty', width: '6.5%' },
  { label: 'Reason', width: '21%' },
  { label: 'Cav.', width: '6.5%' },
  { label: 'Sec', width: '6.5%' },
  { label: 'Remarks', width: '16%' },
];

export const QAF24_COLUMNS: ReadonlyArray<{ label: string; width: string }> = [
  { label: 'Sr.', width: '3.5%' },
  { label: 'Date', width: '8%' },
  { label: 'Items', width: '14%' },
  { label: 'SQC / Stock', width: '5.5%' },
  { label: 'Pack Type', width: '5.5%' },
  { label: 'Pcs/ pack', width: '4.5%' },
  { label: 'Total Box', width: '5%' },
  { label: 'Total Qty.', width: '6%' },
  { label: 'OK Box', width: '4.5%' },
  { label: 'OK Qty.', width: '6%' },
  { label: 'Rej Box', width: '4.5%' },
  { label: 'Rej. Qty.', width: '6%' },
  { label: 'Completed', width: '5.5%' },
  { label: '% Rej.', width: '5%' },
  { label: 'Defects', width: '16%' },
];

export const DISPOSAL_NUMBERING_COLUMNS: ReadonlyArray<{ label: string; width: string }> =
  QAF24_COLUMNS.map((col, idx) => (idx === 3 ? { ...col, label: 'Numbering' } : col));

export const NUMBERING_REPORT_COLUMNS: ReadonlyArray<{ label: string; width: string }> = [
  { label: 'M/c.', width: '3.5%' },
  { label: 'Bottle Name', width: '13.5%' },
  { label: 'Pcs / pack', width: '4.5%' },
  { label: 'Pack I', width: '4.5%' },
  { label: 'Qty. I', width: '5%' },
  { label: 'Pack II', width: '4.5%' },
  { label: 'Qty. II', width: '5%' },
  { label: 'Pack III', width: '4.5%' },
  { label: 'Qty. III', width: '5%' },
  { label: 'Defect', width: '12%' },
  { label: 'Total Qty.', width: '4.5%' },
  { label: 'Previous Balance Qty.', width: '5%' },
  { label: 'Today OK Pack', width: '4.5%' },
  { label: 'Today OK Qty', width: '5%' },
  { label: 'Today Rej. Pack', width: '4.5%' },
  { label: 'Today Rej. Qty', width: '5%' },
  { label: '%', width: '4%' },
  { label: 'Cumm. Balance Qty.', width: '5.5%' },
];

export const DAILY_NUMBERING_REPORT_COLUMNS: ReadonlyArray<{ label: string; width: string }> = [
  { label: 'M/c.', width: '3.5%' },
  { label: 'Bottle Name', width: '12.5%' },
  { label: 'Pcs / pack', width: '4%' },
  { label: 'Defect', width: '12.5%' },
  { label: 'Opening balance (cartons)', width: '4.5%' },
  { label: 'Opening balance (bottles)', width: '5%' },
  { label: 'Previous Balance Qty. (cartons)', width: '4.5%' },
  { label: 'Previous Balance Qty. (bottles)', width: '5%' },
  { label: 'Total Qty. (cartons)', width: '4.5%' },
  { label: 'Total Qty. (bottles)', width: '5%' },
  { label: 'Today OK Pack', width: '5.5%' },
  { label: 'Today OK Qty', width: '6%' },
  { label: 'Today Rej. Pack', width: '5.5%' },
  { label: 'Today Rej. Qty', width: '6%' },
  { label: 'Completed', width: '5.5%' },
  { label: '%', width: '4.5%' },
  { label: 'Cumm. Balance Qty.', width: '6%' },
];

export const groupSqcRowsByBottleForMachine = (rows: MergedGroupRow[]): QaF10BottleGroup[] => {
  const sorted = [...rows].sort((a, b) => {
    const shiftDiff = (a.shift || 99) - (b.shift || 99);
    if (shiftDiff !== 0) return shiftDiff;
    const lotDiff = asText(a.lotNo).localeCompare(asText(b.lotNo), undefined, { numeric: true });
    if (lotDiff !== 0) return lotDiff;
    return a.key.localeCompare(b.key);
  });
  const groups: QaF10BottleGroup[] = [];
  const byKey = new Map<string, QaF10BottleGroup>();
  for (const row of sorted) {
    const bottleKey = asText(row.jobName).toLowerCase() || `__empty_${row.key}`;
    let group = byKey.get(bottleKey);
    if (!group) {
      group = { bottleKey, rows: [] };
      byKey.set(bottleKey, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
};

export const qaf10BottleLabel = (row: MergedGroupRow): string =>
  bottleNameWithJobId({ jobId: row.jobId, bottleName: row.jobName });

export const numDisplay = (value: number): React.ReactNode => (value > 0 ? value : '\u00a0');

export const roundTo2 = (value: number): number => Math.round(value * 100) / 100;

export const shiftIsoByDays = (iso: string, deltaDays: number): string => {
  const parts = parseLocalDayParts(iso);
  const base = parts
    ? new Date(parts.year, parts.month - 1, parts.day)
    : new Date();
  base.setDate(base.getDate() + deltaDays);
  return localIsoDate(base);
};

export const isValidMonth = (value: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export const monthStartIso = (month: string): string => `${month}-01`;

export const monthEndIso = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  const last = new Date(year, mon, 0).getDate();
  return `${month}-${String(last).padStart(2, '0')}`;
};

export const shiftMonthBy = (month: string, deltaMonths: number): string => {
  const [year, mon] = isValidMonth(month)
    ? month.split('-').map(Number)
    : [new Date().getFullYear(), new Date().getMonth() + 1];
  const d = new Date(year, mon - 1 + deltaMonths, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export const formatMonthLabel = (month: string): string => {
  if (!isValidMonth(month)) return month;
  const [year, mon] = month.split('-').map(Number);
  const d = new Date(year, mon - 1, 1);
  return `${d.toLocaleString('en-US', { month: 'long' })} - ${year}`;
};

export const createDisposalReportBuilder = (
  reportMonth: string,
  savedResortingLogs: ResortingLogRecord[],
  kinds: ReadonlySet<ResortingKind>
) => {
  const month = isValidMonth(reportMonth) ? reportMonth : todayIsoDate().slice(0, 7);
  const start = monthStartIso(month);
  const end = monthEndIso(month);
  const rows: DisposalReportRow[] = [];

  const savedBySource = new Map<string, Map<number, ResortingLogRecord>>();
  for (const rec of savedResortingLogs) {
    if (!kinds.has(rec.kind)) continue;
    const mapKey = `${rec.kind}|${rec.source_key}`;
    let byDepth = savedBySource.get(mapKey);
    if (!byDepth) {
      byDepth = new Map<number, ResortingLogRecord>();
      savedBySource.set(mapKey, byDepth);
    }
    byDepth.set(rec.depth, rec);
  }

  const emitSessions = (
    item: string,
    stock: string,
    packType: string,
    pcsPerPack: number,
    sessions: DisposalSessionInput[],
    defects: string
  ) => {
    const merged: DisposalSessionInput[] = [];
    for (const session of sessions) {
      const sameDate = merged.find((entry) => entry.date === session.date);
      if (sameDate) {
        sameDate.okBox += session.okBox;
        sameDate.rejBox += session.rejBox;
      } else {
        merged.push({ ...session });
      }
    }
    for (const session of merged) {
      if (!matchesDateRange(session.date, start, end)) continue;
      const totalBox = Math.max(0, session.opening);
      if (totalBox <= 0) continue;
      const okBox = Math.min(Math.max(0, session.okBox), totalBox);
      const rejBox = Math.min(Math.max(0, session.rejBox), Math.max(0, totalBox - okBox));
      const totalQty = totalBox * pcsPerPack;
      const okQty = okBox * pcsPerPack;
      const rejQty = rejBox * pcsPerPack;
      const denom = okQty + rejQty;
      rows.push({
        key: session.key,
        sr: 0,
        date: session.date,
        item,
        sqcStock: stock,
        packType,
        pcsPerPack,
        totalBox,
        totalQty,
        okBox,
        okQty,
        rejBox,
        rejQty,
        completedCartons: okBox + rejBox,
        rejPct: denom > 0 ? (rejQty / denom) * 100 : 0,
        defects,
      });
    }
  };

  const pushResortingSessions = (
    row: ResortingDetailRow,
    stockLabel?: string,
    includeUnsorted = false
  ) => {
    if (row.packs <= 0 && row.qty <= 0) return;
    const byDepth = savedBySource.get(`${row.kind}|${row.sourceKey}`);
    const ordered: ResortingLogRecord[] = [];
    for (let depth = 0; ; depth += 1) {
      const rec = byDepth?.get(depth);
      if (!rec) break;
      ordered.push(rec);
      const bal = Math.max(0, asNum(rec.opening_packs) - asNum(rec.ok_qty) - asNum(rec.rejected));
      if (bal === 0) break;
    }
    const sessions: DisposalSessionInput[] = [];
    if (ordered.length > 0) {
      let previousDate = row.productionDate;
      for (const rec of ordered) {
        const sessionDate = rec.resorting_date || previousDate;
        const okBox = Math.max(0, asNum(rec.ok_qty));
        const rejBox = Math.max(0, asNum(rec.rejected));
        if (okBox + rejBox > 0) {
          sessions.push({
            key: `${row.sourceKey}#d${rec.depth}`,
            date: sessionDate,
            opening: Math.max(0, asNum(rec.opening_packs)),
            okBox,
            rejBox,
          });
        }
        previousDate = sessionDate;
      }
      if (sessions.length === 0 && includeUnsorted) {
        const first = ordered[0];
        sessions.push({
          key: `${row.sourceKey}#d${first.depth}`,
          date: first.resorting_date || row.productionDate,
          opening: Math.max(0, asNum(first.opening_packs)),
          okBox: 0,
          rejBox: 0,
        });
      }
    } else if (includeUnsorted) {
      sessions.push({
        key: `${row.sourceKey}#d0`,
        date: row.productionDate,
        opening: Math.max(0, asNum(row.packs)),
        okBox: 0,
        rejBox: 0,
      });
    }
    if (sessions.length === 0) return;
    emitSessions(
      bottleNameWithJobId(row),
      stockLabel ?? asText(row.lotNo),
      asText(row.packType),
      Math.max(0, asNum(row.pcsPerPack)),
      sessions,
      asText(row.reason)
    );
  };

  const finalize = (): DisposalReportRow[] => {
    const keyParts = (key: string): { base: string; depth: number } => {
      const marker = key.lastIndexOf('#d');
      if (marker < 0) return { base: key, depth: 0 };
      return { base: key.slice(0, marker), depth: Number(key.slice(marker + 2)) || 0 };
    };
    rows.sort((a, b) => {
      const d = a.date.localeCompare(b.date);
      if (d !== 0) return d;
      const i = a.item.localeCompare(b.item);
      if (i !== 0) return i;
      const aKey = keyParts(a.key);
      const bKey = keyParts(b.key);
      const k = aKey.base.localeCompare(bKey.base);
      if (k !== 0) return k;
      return aKey.depth - bKey.depth;
    });
    return rows.map((row, idx) => ({ ...row, sr: idx + 1 }));
  };

  return { emitSessions, pushResortingSessions, finalize };
};

export interface QaF10ReportData {
  machineGroups: Map<MachineNo, QaF10BottleGroup[]>;
  qcHolds: QcHoldGroupRow[];
  totalPacks: number;
  totalQty: number;
  sqcCount: number;
}

export interface NumberingReportSheetData {
  machines: Map<MachineNo, NumberingReportMachineData>;
  totals: NumberingReportTotals;
  bottleCount: number;
}

export interface ResortingReportsDataBundle {
  qaf10ReportData: QaF10ReportData;
  numberingReportSheetData: NumberingReportSheetData;
  disposalReportData: DisposalReportRow[];
  disposalNumberingReportData: DisposalReportRow[];
  latestSqcQcDate: string;
  latestNumberingDate: string;
  latestDisposalMonth: string;
  latestDisposalNumberingMonth: string;
}

export interface UseResortingReportsDataParams {
  reportDate: string;
  reportMonth: string;
  reportSubTab: ReportSubTab;
  savedResortingLogs: ResortingLogRecord[];
  sqcGroupsByMachine: Map<MachineNo, MergedGroupRow[]>;
  qcGroups: QcHoldGroupRow[];
  numberingGroupsByMachine: Map<MachineNo, MergedGroupRow[]>;
  pdiRows: PdiDisposalInputRow[];
  inputContinuationById: Record<string, InputContinuationState>;
  buildInputContinuationChain: (
    parentId: string,
    totalCartons: number,
    parentOk: string,
    parentRejected: string
  ) => InputContinuationChainRow[];
  resortingBatches: ResortingBatchProgressSource[];
  resortingDateByUiId: Record<string, string>;
  childProgressById: Record<string, ChildProgressState>;
}

export const useResortingReportsData = ({
  reportDate,
  reportMonth,
  reportSubTab,
  savedResortingLogs,
  sqcGroupsByMachine,
  qcGroups,
  numberingGroupsByMachine,
  pdiRows,
  inputContinuationById,
  buildInputContinuationChain,
  resortingBatches,
  resortingDateByUiId,
  childProgressById,
}: UseResortingReportsDataParams): ResortingReportsDataBundle => {
  const disposalReportData = useMemo(() => {
    const builder = createDisposalReportBuilder(
      reportMonth,
      savedResortingLogs,
      new Set<ResortingKind>(['sqc', 'qc'])
    );

    const pushPdiSessions = (row: PdiDisposalInputRow) => {
      if (!isPersistedInputRow(row)) return;
      const cartons = Math.max(0, asNum(row.cartons));
      const pcsPerPack = Math.max(0, asNum(row.packSize));
      if (cartons <= 0 && pcsPerPack <= 0) return;
      const parentDate = row.resortingDate || row.date || todayIsoDate();
      const sessions: DisposalSessionInput[] = [];
      const parentOk = Math.max(0, asNum(row.okQty));
      const parentRej = Math.max(0, asNum(row.rejected));
      if (parentOk + parentRej > 0) {
        sessions.push({
          key: `pdi:${row.id}#d0`,
          date: parentDate,
          opening: cartons,
          okBox: parentOk,
          rejBox: parentRej,
        });
      }
      let previousDate = parentDate;
      for (const child of buildInputContinuationChain(row.id, cartons, row.okQty, row.rejected)) {
        const sessionDate = child.date || previousDate;
        const okBox = Math.max(0, child.okQty);
        const rejBox = Math.max(0, child.rejected);
        if (okBox + rejBox > 0) {
          sessions.push({
            key: `pdi:${row.id}#d${child.depth}`,
            date: sessionDate,
            opening: Math.max(0, child.openingCartons),
            okBox,
            rejBox,
          });
        }
        previousDate = sessionDate;
      }
      if (sessions.length === 0) return;
      builder.emitSessions(
        bottleNameWithJobId({ jobId: row.batchId, bottleName: row.bottleName }),
        'Stock',
        asText(row.packType),
        pcsPerPack,
        sessions,
        asText(row.defect)
      );
    };

    for (const machineRows of sqcGroupsByMachine.values()) {
      for (const row of machineRows) builder.pushResortingSessions(detailRowFromSqcGroup(row), undefined, false);
    }
    for (const row of qcGroups) builder.pushResortingSessions(detailRowFromQcGroup(row), 'QC Hold', true);
    for (const row of dedupeById(pdiRows)) pushPdiSessions(row);

    return builder.finalize();
  }, [reportMonth, savedResortingLogs, sqcGroupsByMachine, qcGroups, pdiRows, inputContinuationById, buildInputContinuationChain]);

  const disposalNumberingReportData = useMemo(() => {
    const builder = createDisposalReportBuilder(
      reportMonth,
      savedResortingLogs,
      new Set<ResortingKind>(['numbering'])
    );
    for (const machineRows of numberingGroupsByMachine.values()) {
      for (const group of machineRows) {
        const detail = detailRowFromNumberingGroup(group);
        const refLabel = asText(detail.lotNo) || (detail.machineNo ? `MC-${detail.machineNo}` : 'Numbering');
        builder.pushResortingSessions(detail, refLabel, false);
      }
    }
    return builder.finalize();
  }, [reportMonth, savedResortingLogs, numberingGroupsByMachine]);

  const qaf10ReportData = useMemo<QaF10ReportData>(() => {
    const machineGroups = new Map<MachineNo, QaF10BottleGroup[]>();
    let totalPacks = 0;
    let totalQty = 0;
    let sqcCount = 0;
    for (const machineNo of MACHINE_NUMBERS) {
      const machineRows = (sqcGroupsByMachine.get(machineNo) ?? []).filter((row) =>
        matchesDateRange(row.productionDate, reportDate, reportDate)
      );
      const groups = groupSqcRowsByBottleForMachine(machineRows);
      machineGroups.set(machineNo, groups);
      for (const row of machineRows) {
        sqcCount += 1;
        if (!row.isZero) {
          totalPacks += row.packs;
          totalQty += row.qty;
        }
      }
    }
    const qcHolds = qcGroups
      .filter((row) => matchesDateRange(row.productionDate, reportDate, reportDate))
      .sort((a, b) => a.machineNo - b.machineNo || (a.shift || 99) - (b.shift || 99));
    return { machineGroups, qcHolds, totalPacks, totalQty, sqcCount };
  }, [sqcGroupsByMachine, qcGroups, reportDate]);

  const numberingReportSheetData = useMemo<NumberingReportSheetData>(() => {
    const dailyMode = reportSubTab === 'daily_numbering';
    const reportBatchBySourceKey = new Map(resortingBatches.map((batch) => [batch.sourceKey, batch]));
    const reportProgressFor = (sourceKey: string, holdPacks: number): ProgressSnapshot => {
      const entry = reportBatchBySourceKey.get(sourceKey)?.entries[0];
      const okQty = Math.min(Math.max(0, entry?.okQty ?? 0), Math.max(0, holdPacks));
      const rejected = Math.min(
        Math.max(0, entry?.rejected ?? 0),
        Math.max(0, holdPacks - okQty)
      );
      return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
    };
    const childProgressFor = (uiId: string, holdPacks: number): ProgressSnapshot => {
      const saved = childProgressById[uiId];
      const okQty = Math.min(Math.max(0, saved?.okQty ?? 0), Math.max(0, holdPacks));
      const rejected = Math.min(
        Math.max(0, saved?.rejected ?? 0),
        Math.max(0, holdPacks - okQty)
      );
      return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
    };

    const machines = new Map<MachineNo, NumberingReportMachineData>();
    const totals: NumberingReportTotals = {
      shift1Pack: 0,
      shift1Qty: 0,
      shift2Pack: 0,
      shift2Qty: 0,
      shift3Pack: 0,
      shift3Qty: 0,
      totalPack: 0,
      totalQty: 0,
      prevBalancePack: 0,
      prevBalanceQty: 0,
      todayOkPack: 0,
      todayOkQty: 0,
      todayRejPack: 0,
      todayRejQty: 0,
      openingBalancePack: 0,
      openingBalanceQty: 0,
      completedPack: 0,
      rejPct: null,
      cummBalanceQty: 0,
    };
    let bottleCount = 0;

    interface DailyAggInternal {
      row: NumberingReportBottleRow;
      freshPack: number;
      freshQty: number;
      carryPack: number;
      carryQty: number;
      hasDirectActivity: boolean;
    }

    for (const machineNo of MACHINE_NUMBERS) {
      const baseList = numberingGroupsByMachine.get(machineNo) ?? [];
      const rowMap = new Map<string, DailyAggInternal>();
      const orderedEntries: DailyAggInternal[] = [];
      const rowDefectLists = new Map<string, string[]>();

      const sortedBases = [...baseList].sort((a, b) => {
        const shiftDiff = (a.shift || 99) - (b.shift || 99);
        if (shiftDiff !== 0) return shiftDiff;
        const nameDiff = a.jobName.localeCompare(b.jobName);
        if (nameDiff !== 0) return nameDiff;
        return a.jobId.localeCompare(b.jobId);
      });
      const reportMs = normalizedDateMs(reportDate);

      for (const base of sortedBases) {
        const productionMs = normalizedDateMs(base.productionDate);
        if (reportMs !== null && productionMs !== null && productionMs > reportMs) continue;

        const isFresh = matchesDateRange(base.productionDate, reportDate, reportDate);
        const sessions: Array<{ sessionDate: string; openingPacks: number; okQty: number; rejected: number }> = [];
        const p0 = reportProgressFor(base.sourceKey, base.packs);
        sessions.push({
          sessionDate: resortingDateByUiId[base.sourceKey] || base.productionDate,
          openingPacks: base.packs,
          okQty: p0.okQty,
          rejected: p0.rejected,
        });
        let balance = p0.balance;
        let ok = p0.okQty;
        let rej = p0.rejected;
        let depth = 0;
        while (balance > 0 && ok + rej > 0) {
          depth += 1;
          const uiId = `${base.sourceKey}#${depth}`;
          const child = childProgressFor(uiId, balance);
          sessions.push({
            sessionDate:
              resortingDateByUiId[uiId] ||
              (dailyMode ? sessions[sessions.length - 1].sessionDate : todayIsoDate()),
            openingPacks: balance,
            okQty: child.okQty,
            rejected: child.rejected,
          });
          balance = child.balance;
          ok = child.okQty;
          rej = child.rejected;
        }

        const sessionsToday = base.isZero
          ? []
          : sessions.filter((s) => matchesDateRange(s.sessionDate, reportDate, reportDate));
        const sessionsBefore = base.isZero
          ? []
          : sessions.filter((s) => {
              if (matchesDateRange(s.sessionDate, reportDate, reportDate)) return false;
              const sessionMs = normalizedDateMs(s.sessionDate);
              return reportMs !== null && sessionMs !== null && sessionMs < reportMs;
            });

        let carriedPacks = base.packs;
        for (const s of sessionsBefore) {
          carriedPacks = Math.max(0, s.openingPacks - s.okQty - s.rejected);
        }

        const hasCarryBalance = dailyMode && !isFresh && carriedPacks > 0 && productionMs !== null;
        if (!isFresh && sessionsToday.length === 0 && !hasCarryBalance) continue;

        const openingPacksForDay = sessionsToday.length > 0
          ? sessionsToday[0].openingPacks
          : (isFresh ? base.packs : carriedPacks);

        const rawBottleName = base.jobName || '';
        const pcsPerPack = base.pcsPerPack || 0;
        const displayJobId = jobIdForDisplay({ jobId: base.jobId, bottleName: rawBottleName });
        const displayBottleName = dailyMode
          ? rawBottleName
          : bottleNameWithJobId({ jobId: base.jobId, bottleName: rawBottleName });
        const rowKey = `${rawBottleName.toLowerCase()}|${displayJobId.toLowerCase()}|${pcsPerPack}`;
        let entry = rowMap.get(rowKey);
        if (!entry) {
          entry = {
            row: {
              key: rowKey,
              bottleName: displayBottleName,
              pcsPerPack,
              defect: '',
              openingBalancePack: 0,
              openingBalanceQty: 0,
              shift1Pack: 0,
              shift1Qty: 0,
              shift2Pack: 0,
              shift2Qty: 0,
              shift3Pack: 0,
              shift3Qty: 0,
              totalPack: 0,
              totalQty: 0,
              prevBalancePack: 0,
              prevBalanceQty: 0,
              todayOkPack: 0,
              todayOkQty: 0,
              todayRejPack: 0,
              todayRejQty: 0,
              completedPack: 0,
              rejPct: null,
              cummBalanceQty: 0,
            },
            freshPack: 0,
            freshQty: 0,
            carryPack: 0,
            carryQty: 0,
            hasDirectActivity: false,
          };
          rowMap.set(rowKey, entry);
          orderedEntries.push(entry);
        }
        const agg = entry.row;
        if (isFresh || sessionsToday.length > 0) {
          entry.hasDirectActivity = true;
        }

        if (isFresh && !base.isZero) {
          if (base.shift === 1) {
            agg.shift1Pack += base.packs;
            agg.shift1Qty += base.qty;
          } else if (base.shift === 2) {
            agg.shift2Pack += base.packs;
            agg.shift2Qty += base.qty;
          } else if (base.shift === 3) {
            agg.shift3Pack += base.packs;
            agg.shift3Qty += base.qty;
          }
          entry.freshPack += base.packs;
          entry.freshQty += base.qty;
        }

        if (!isFresh && !base.isZero && carriedPacks > 0) {
          entry.carryPack += openingPacksForDay;
          entry.carryQty += openingPacksForDay * pcsPerPack;
        }

        if (base.reason && !base.isZero) {
          const defectParts = base.reason.split(',');
          const rowParts = rowDefectLists.get(rowKey) ?? [];
          rowParts.push(...defectParts);
          rowDefectLists.set(rowKey, rowParts);
        }

        for (const s of sessionsToday) {
          agg.todayOkPack += s.okQty;
          agg.todayOkQty += s.okQty * pcsPerPack;
          agg.todayRejPack += s.rejected;
          agg.todayRejQty += s.rejected * pcsPerPack;
          agg.completedPack += s.okQty + s.rejected;
        }
      }

      const orderedRows: NumberingReportBottleRow[] = [];
      for (const entry of orderedEntries) {
        if (dailyMode && !entry.hasDirectActivity) continue;
        const agg = entry.row;
        agg.defect = dedupe(rowDefectLists.get(agg.key) ?? []);
        agg.openingBalancePack = entry.freshPack;
        agg.openingBalanceQty = entry.freshQty;
        agg.prevBalancePack = entry.carryPack;
        agg.prevBalanceQty = entry.carryQty;
        agg.totalPack = entry.freshPack + entry.carryPack;
        agg.totalQty = entry.freshQty + entry.carryQty;
        const sortedQty = agg.todayOkQty + agg.todayRejQty;
        agg.rejPct = sortedQty > 0 ? (agg.todayRejQty / sortedQty) * 100 : null;
        agg.cummBalanceQty = Math.max(0, agg.totalQty - agg.todayOkQty - agg.todayRejQty);

        orderedRows.push(agg);

        totals.shift1Pack += agg.shift1Pack;
        totals.shift1Qty += agg.shift1Qty;
        totals.shift2Pack += agg.shift2Pack;
        totals.shift2Qty += agg.shift2Qty;
        totals.shift3Pack += agg.shift3Pack;
        totals.shift3Qty += agg.shift3Qty;
        totals.totalPack += agg.totalPack;
        totals.totalQty += agg.totalQty;
        totals.prevBalancePack += agg.prevBalancePack;
        totals.prevBalanceQty += agg.prevBalanceQty;
        totals.todayOkPack += agg.todayOkPack;
        totals.todayOkQty += agg.todayOkQty;
        totals.todayRejPack += agg.todayRejPack;
        totals.todayRejQty += agg.todayRejQty;
        totals.openingBalancePack += agg.openingBalancePack;
        totals.openingBalanceQty += agg.openingBalanceQty;
        totals.completedPack += agg.completedPack;
        totals.cummBalanceQty += agg.cummBalanceQty;
      }

      bottleCount += orderedRows.length;
      machines.set(machineNo, { bottleRows: orderedRows });
    }

    const totalSortedQty = totals.todayOkQty + totals.todayRejQty;
    totals.rejPct = totalSortedQty > 0 ? (totals.todayRejQty / totalSortedQty) * 100 : null;

    return { machines, totals, bottleCount };
  }, [numberingGroupsByMachine, reportDate, reportSubTab, resortingBatches, resortingDateByUiId, childProgressById]);

  const latestSqcQcDate = useMemo(() => {
    let latest = '';
    for (const machineRows of sqcGroupsByMachine.values()) {
      for (const row of machineRows) {
        const iso = normalizeIsoDate(row.productionDate);
        if (iso && iso > latest) latest = iso;
      }
    }
    for (const row of qcGroups) {
      const iso = normalizeIsoDate(row.productionDate);
      if (iso && iso > latest) latest = iso;
    }
    return latest;
  }, [sqcGroupsByMachine, qcGroups]);

  const latestNumberingDate = useMemo(() => {
    let latest = '';
    for (const machineRows of numberingGroupsByMachine.values()) {
      for (const row of machineRows) {
        const iso = normalizeIsoDate(row.productionDate);
        if (iso && iso > latest) latest = iso;
      }
    }
    for (const rec of savedResortingLogs) {
      if (rec.kind !== 'numbering') continue;
      const iso = normalizeIsoDate(rec.resorting_date);
      if (iso && iso > latest) latest = iso;
    }
    return latest;
  }, [numberingGroupsByMachine, savedResortingLogs]);

  const latestDisposalMonth = useMemo(() => {
    let latest = '';
    for (const rec of savedResortingLogs) {
      if (rec.kind !== 'sqc' && rec.kind !== 'qc') continue;
      const iso = normalizeIsoDate(rec.resorting_date);
      if (iso && iso.slice(0, 7) > latest) latest = iso.slice(0, 7);
    }
    for (const row of qcGroups) {
      const iso = normalizeIsoDate(row.productionDate);
      if (iso && iso.slice(0, 7) > latest) latest = iso.slice(0, 7);
    }
    for (const row of pdiRows) {
      if (!isPersistedInputRow(row)) continue;
      const iso = normalizeIsoDate(row.resortingDate || row.date);
      if (iso && iso.slice(0, 7) > latest) latest = iso.slice(0, 7);
    }
    return latest;
  }, [savedResortingLogs, qcGroups, pdiRows]);

  const latestDisposalNumberingMonth = useMemo(() => {
    let latest = '';
    for (const rec of savedResortingLogs) {
      if (rec.kind !== 'numbering') continue;
      const iso = normalizeIsoDate(rec.resorting_date);
      if (iso && iso.slice(0, 7) > latest) latest = iso.slice(0, 7);
    }
    return latest;
  }, [savedResortingLogs]);

  return {
    qaf10ReportData,
    numberingReportSheetData,
    disposalReportData,
    disposalNumberingReportData,
    latestSqcQcDate,
    latestNumberingDate,
    latestDisposalMonth,
    latestDisposalNumberingMonth,
  };
};

export const ReportControlBar: React.FC<{
  subTab: ReportSubTab;
  onSubTabChange: (next: ReportSubTab) => void;
  reportDate: string;
  onReportDateChange: (nextIso: string) => void;
  reportMonth?: string;
  onReportMonthChange?: (nextMonth: string) => void;
  summaryText: string;
}> = ({ subTab, onSubTabChange, reportDate, onReportDateChange, reportMonth = '', onReportMonthChange, summaryText }) => (
  <div className="prm-qaf10-bar print:hidden">
    <div className="prm-qaf10-bar-left">
      <div className="prm-qaf10-subtabs" role="group" aria-label="Report type">
        <button
          type="button"
          aria-pressed={subTab === 'sqc_qc'}
          onClick={() => onSubTabChange('sqc_qc')}
          className={`prm-qaf10-subtab${subTab === 'sqc_qc' ? ' prm-qaf10-subtab--active' : ''}`}
        >
          SQC / QC Hold
        </button>
        <button
          type="button"
          aria-pressed={subTab === 'daily_numbering'}
          onClick={() => onSubTabChange('daily_numbering')}
          className={`prm-qaf10-subtab${subTab === 'daily_numbering' ? ' prm-qaf10-subtab--active' : ''}`}
        >
          Daily Numbering
        </button>
        <button
          type="button"
          aria-pressed={subTab === 'disposal'}
          onClick={() => onSubTabChange('disposal')}
          className={`prm-qaf10-subtab${subTab === 'disposal' ? ' prm-qaf10-subtab--active' : ''}`}
        >
          Disposal of Non Conformity
        </button>
        <button
          type="button"
          aria-pressed={subTab === 'disposal_numbering'}
          onClick={() => onSubTabChange('disposal_numbering')}
          className={`prm-qaf10-subtab${subTab === 'disposal_numbering' ? ' prm-qaf10-subtab--active' : ''}`}
        >
          Disposal of Numbering
        </button>
      </div>
      {subTab === 'disposal' || subTab === 'disposal_numbering' ? (
        <>
          <label htmlFor="prm-qaf24-month-picker" className="prm-qaf10-bar-label">
            Production Month
          </label>
          <button
            type="button"
            className="prm-qaf10-nav-btn prm-qaf10-nav-arrow"
            title="Previous month"
            aria-label="Previous month"
            onClick={() => onReportMonthChange?.(shiftMonthBy(reportMonth, -1))}
          >
            ‹
          </button>
          <input
            id="prm-qaf24-month-picker"
            type="month"
            className="prm-qaf10-date-input"
            value={reportMonth}
            onChange={(e) => {
              if (isValidMonth(e.target.value)) onReportMonthChange?.(e.target.value);
            }}
          />
          <button
            type="button"
            className="prm-qaf10-nav-btn prm-qaf10-nav-arrow"
            title="Next month"
            aria-label="Next month"
            onClick={() => onReportMonthChange?.(shiftMonthBy(reportMonth, 1))}
          >
            ›
          </button>
          <button
            type="button"
            className="prm-qaf10-nav-btn"
            onClick={() => onReportMonthChange?.(todayIsoDate().slice(0, 7))}
          >
            This Month
          </button>
        </>
      ) : (
        <>
          <label htmlFor="prm-qaf10-date-picker" className="prm-qaf10-bar-label">
            Production Date
          </label>
          <button
            type="button"
            className="prm-qaf10-nav-btn prm-qaf10-nav-arrow"
            title="Previous day"
            aria-label="Previous day"
            onClick={() => onReportDateChange(shiftIsoByDays(reportDate, -1))}
          >
            ‹
          </button>
          <input
            id="prm-qaf10-date-picker"
            type="date"
            className="prm-qaf10-date-input"
            value={reportDate}
            onChange={(e) => {
              if (isValidIso(e.target.value)) onReportDateChange(e.target.value);
            }}
          />
          <button
            type="button"
            className="prm-qaf10-nav-btn prm-qaf10-nav-arrow"
            title="Next day"
            aria-label="Next day"
            onClick={() => onReportDateChange(shiftIsoByDays(reportDate, 1))}
          >
            ›
          </button>
          <button
            type="button"
            className="prm-qaf10-nav-btn"
            onClick={() => onReportDateChange(todayIsoDate())}
          >
            Today
          </button>
        </>
      )}
    </div>
    <div className="prm-qaf10-summary">{summaryText}</div>
  </div>
);

export const QaF10ReportSheet: React.FC<{
  subTab: ReportSubTab;
  onSubTabChange: (next: ReportSubTab) => void;
  reportDate: string;
  onReportDateChange: (nextIso: string) => void;
  machineGroups: Map<MachineNo, QaF10BottleGroup[]>;
  qcHolds: QcHoldGroupRow[];
  totalPacks: number;
  totalQty: number;
  sqcCount: number;
  defectCategoryByName: Map<string, string>;
  loading: boolean;
  loadError: string;
  latestAvailableDate?: string;
}> = ({
  subTab,
  onSubTabChange,
  reportDate,
  onReportDateChange,
  machineGroups,
  qcHolds,
  totalPacks,
  totalQty,
  sqcCount,
  defectCategoryByName,
  loading,
  loadError,
  latestAvailableDate = '',
}) => {
  const displayDate = toDisplayDate(reportDate);
  const visibleSqcMachines = MACHINE_NUMBERS.filter(
    (machineNo) => (machineGroups.get(machineNo)?.length ?? 0) > 0
  );
  const hasAnyEntries = visibleSqcMachines.length > 0 || qcHolds.length > 0;
  return (
    <div className="prm-qaf10-sheet">
      <ReportControlBar
        subTab={subTab}
        onSubTabChange={onSubTabChange}
        reportDate={reportDate}
        onReportDateChange={onReportDateChange}
        summaryText={`Date: ${displayDate} · SQC Rows: ${sqcCount} · QC Hold: ${qcHolds.length} · Total Packs: ${totalPacks} · Total Qty: ${totalQty}`}
      />

      {loading ? (
        <p className="prm-status">Loading saved SQC / QC HOLD entries…</p>
      ) : loadError ? (
        <p className="prm-status prm-status--error">{loadError}</p>
      ) : null}

      <div className="prm-table-scroll">
        <table className="prm-qaf10-grid">
          <colgroup>
            {QAF10_COLUMNS.map((col, idx) => (
              <col key={`qaf10-col-${idx}`} style={{ width: col.width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="prm-qaf10-title" colSpan={10}>
                REPORT OF NON CONFORMING MATERIALS
              </th>
              <th className="prm-qaf10-code">QA-F-10</th>
            </tr>
            <tr>
              <th className="prm-qaf10-subtitle" colSpan={10}>
                Material kept aside for Resorting. ( SQC/QC Hold).
              </th>
              <th className="prm-qaf10-date">{displayDate}</th>
            </tr>
            <tr>
              {QAF10_COLUMNS.map((col) => (
                <th key={`qaf10-head-${col.label}`}>{col.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {!hasAnyEntries ? (
              <tr>
                <td colSpan={QAF10_COLUMNS.length} style={{ textAlign: 'center', padding: '16px 8px', fontWeight: 700 }}>
                  <div>no data entries for today</div>
                  {latestAvailableDate && latestAvailableDate !== reportDate && (
                    <div className="mt-1.5 text-[11px] font-medium text-slate-600 print:hidden">
                      Latest saved SQC / QC Hold entries are on {toDisplayDate(latestAvailableDate)}.{' '}
                      <button
                        type="button"
                        onClick={() => onReportDateChange(latestAvailableDate)}
                        className="font-semibold text-blue-700 underline hover:text-blue-900"
                      >
                        Jump to {toDisplayDate(latestAvailableDate)}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ) : (
              <>
                {visibleSqcMachines.map((machineNo) => {
                  const bottleGroups = machineGroups.get(machineNo) ?? [];
                  const totalMachineRows = bottleGroups.reduce((sum, g) => sum + g.rows.length, 0);

                  return (
                    <React.Fragment key={`qaf10-mc-${machineNo}`}>
                      {bottleGroups.map((group, groupIdx) => (
                        <React.Fragment key={`qaf10-mc-${machineNo}-bg-${groupIdx}`}>
                          {group.rows.map((row, rowIdx) => {
                            const isFirstOfMachine = groupIdx === 0 && rowIdx === 0;
                            const active = !row.isZero && (row.packs > 0 || row.qty > 0);
                            return (
                              <tr key={`qaf10-mc-${machineNo}-${row.sourceKey}-${rowIdx}`}>
                                {isFirstOfMachine && (
                                  <td className="prm-qaf10-mc" rowSpan={totalMachineRows}>
                                    {machineNo}
                                  </td>
                                )}
                                <td className="prm-qaf10-name">
                                  {qaf10BottleLabel(row) || '\u00a0'}
                                </td>
                                <td>
                                  {active && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : '\u00a0'}
                                </td>
                                <td>{!row.isZero ? blankOr(row.lotNo) || '\u00a0' : '\u00a0'}</td>
                                <td>{active && row.pcsPerPack > 0 ? row.pcsPerPack : '\u00a0'}</td>
                                <td>{active && row.packs > 0 ? row.packs : '\u00a0'}</td>
                                <td>{active && row.qty > 0 ? row.qty : '\u00a0'}</td>
                                <td className="prm-qaf10-reason">
                                  {!row.isZero && row.reason ? (
                                    <DefectTags value={row.reason} categoryByName={defectCategoryByName} />
                                  ) : '\u00a0'}
                                </td>
                                <td>{!row.isZero && row.cav ? row.cav : '\u00a0'}</td>
                                <td>{!row.isZero && row.sec ? row.sec : '\u00a0'}</td>
                                <td className="prm-qaf10-remarks">
                                  {!row.isZero && row.remarks ? row.remarks : '\u00a0'}
                                </td>
                              </tr>
                            );
                          })}
                        </React.Fragment>
                      ))}
                    </React.Fragment>
                  );
                })}

                <tr className="prm-qaf10-total">
                  <td className="prm-name-cell" colSpan={5}>Total</td>
                  <td>{totalPacks > 0 ? totalPacks : 0}</td>
                  <td>{totalQty > 0 ? totalQty : 0}</td>
                  <td>&nbsp;</td>
                  <td>&nbsp;</td>
                  <td>&nbsp;</td>
                  <td>&nbsp;</td>
                </tr>

                <tr className="prm-qaf10-section-gap" aria-hidden="true">
                  <td colSpan={QAF10_COLUMNS.length}>&nbsp;</td>
                </tr>

                <tr className="prm-qaf10-qchold-banner">
                  <td colSpan={QAF10_COLUMNS.length}>QC HOLD</td>
                </tr>

                {qcHolds.length === 0 ? (
                  <tr>
                    <td colSpan={QAF10_COLUMNS.length} className="prm-qaf10-qchold-empty">Nil</td>
                  </tr>
                ) : (
                  qcHolds.map((hold, idx) => (
                    <tr key={`qaf10-qchold-${hold.sourceKey}-${idx}`}>
                      <td className="prm-qaf10-mc">{hold.machineNo}</td>
                      <td className="prm-qaf10-name">{hold.jobName || '\u00a0'}</td>
                      <td>{hold.shift ? ROMAN_SHIFT[hold.shift] || String(hold.shift) : '\u00a0'}</td>
                      <td>{blankOr(hold.lotNo) || '\u00a0'}</td>
                      <td>{hold.pcsPerPack > 0 ? hold.pcsPerPack : '\u00a0'}</td>
                      <td>{hold.packs > 0 ? hold.packs : '\u00a0'}</td>
                      <td>{hold.qty > 0 ? hold.qty : '\u00a0'}</td>
                      <td className="prm-qaf10-reason">
                        {hold.defects ? (
                          <DefectTags value={hold.defects} categoryByName={defectCategoryByName} />
                        ) : '\u00a0'}
                      </td>
                      <td>{hold.mould || '\u00a0'}</td>
                      <td>{hold.section || '\u00a0'}</td>
                      <td className="prm-qaf10-remarks">{hold.remarks || '\u00a0'}</td>
                    </tr>
                  ))
                )}
              </>
            )}

            <tr className="prm-qaf10-note-row">
              <td colSpan={QAF10_COLUMNS.length}>
                Note : Amber colour of the bottle is within specification.
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="prm-qaf10-signatures">
        <div className="prm-qaf10-signature">Q.A. Executive</div>
        <div className="prm-qaf10-signature">HOD QA</div>
      </div>
      <div className="prm-qaf10-cc">
        cc : Director / Design &amp; Dev. / Mould Workshop / Costing / Warehouse / Glass.
      </div>
    </div>
  );
};

export const NumberingReportSheet: React.FC<{
  subTab: ReportSubTab;
  onSubTabChange: (next: ReportSubTab) => void;
  reportDate: string;
  onReportDateChange: (nextIso: string) => void;
  machines: Map<MachineNo, NumberingReportMachineData>;
  totals: NumberingReportTotals;
  bottleCount: number;
  defectCategoryByName: Map<string, string>;
  loading: boolean;
  loadError: string;
  showShifts?: boolean;
  latestAvailableDate?: string;
}> = ({
  subTab,
  onSubTabChange,
  reportDate,
  onReportDateChange,
  machines,
  totals,
  bottleCount,
  defectCategoryByName,
  loading,
  loadError,
  showShifts = true,
  latestAvailableDate = '',
}) => {
  const displayDate = toDisplayDate(reportDate);
  const columns = showShifts ? NUMBERING_REPORT_COLUMNS : DAILY_NUMBERING_REPORT_COLUMNS;
  const colCount = columns.length;
  const title = showShifts ? 'NUMBERING REPORT' : 'DAILY NUMBERING REPORT';
  const visibleMachines = showShifts
    ? MACHINE_NUMBERS
    : MACHINE_NUMBERS.filter((machineNo) => (machines.get(machineNo)?.bottleRows.length ?? 0) > 0);
  return (
    <div className="prm-qaf10-sheet">
      <style>{'@page { size: A4 landscape; margin: 0; }'}</style>
      <ReportControlBar
        subTab={subTab}
        onSubTabChange={onSubTabChange}
        reportDate={reportDate}
        onReportDateChange={onReportDateChange}
        summaryText={`Date: ${displayDate} · Bottles: ${bottleCount} · Total Qty: ${totals.totalQty} · Today OK: ${totals.todayOkQty} · Today Rej: ${totals.todayRejQty} · Cumm. Bal: ${totals.cummBalanceQty}`}
      />

      {loading ? (
        <p className="prm-status">Loading saved NUMBERING entries…</p>
      ) : loadError ? (
        <p className="prm-status prm-status--error">{loadError}</p>
      ) : null}

      <div className="prm-num-caption">
        <span>Please find below the Daily Report of Bottles kept aside for Pallet Sorting. ( Numbering).</span>
        <span>Date : {displayDate}</span>
      </div>

      <div className="prm-table-scroll">
        <table className="prm-num-grid prm-num-report-grid">
          <colgroup>
            {columns.map((col, idx) => (
              <col key={`num-rep-col-${idx}`} style={{ width: col.width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="prm-num-title prm-num-report-title" colSpan={colCount}>{title}</th>
            </tr>
            {showShifts ? (
              <>
                <tr>
                  <th rowSpan={3}>M/c.</th>
                  <th rowSpan={3}>Bottle Name</th>
                  <th rowSpan={3}>Pcs /<br />pack</th>
                  <th colSpan={6}>Shift wise ( Packets and Qty.)</th>
                  <th rowSpan={3}>Defect</th>
                  <th rowSpan={3}>Total<br />Qty.</th>
                  <th rowSpan={3}>Previous<br />Balance<br />Qty.</th>
                  <th rowSpan={3}>Today<br />OK Pack</th>
                  <th rowSpan={3}>Today<br />OK Qty</th>
                  <th rowSpan={3}>Today<br />Rej. Pack</th>
                  <th rowSpan={3}>Today<br />Rej. Qty</th>
                  <th rowSpan={3}>%</th>
                  <th rowSpan={3}>Cumm.<br />Balance<br />Qty.</th>
                </tr>
                <tr>
                  <th colSpan={2}>I</th>
                  <th colSpan={2}>II</th>
                  <th colSpan={2}>III</th>
                </tr>
                <tr>
                  <th>Pack</th>
                  <th>Qty.</th>
                  <th>Pack</th>
                  <th>Qty.</th>
                  <th>Pack</th>
                  <th>Qty.</th>
                </tr>
              </>
            ) : (
              <>
                <tr>
                  <th rowSpan={2}>M/c.</th>
                  <th rowSpan={2}>Bottle Name</th>
                  <th rowSpan={2}>Pcs /<br />pack</th>
                  <th rowSpan={2}>Defect</th>
                  <th colSpan={2}>Opening<br />balance</th>
                  <th colSpan={2}>Previous<br />Balance<br />Qty.</th>
                  <th colSpan={2}>Total<br />Qty.</th>
                  <th rowSpan={2}>Today<br />OK Pack</th>
                  <th rowSpan={2}>Today<br />OK Qty</th>
                  <th rowSpan={2}>Today<br />Rej. Pack</th>
                  <th rowSpan={2}>Today<br />Rej. Qty</th>
                  <th rowSpan={2}>Completed</th>
                  <th rowSpan={2}>%</th>
                  <th rowSpan={2}>Cumm.<br />Balance<br />Qty.</th>
                </tr>
                <tr>
                  <th>cartons</th>
                  <th>bottles</th>
                  <th>cartons</th>
                  <th>bottles</th>
                  <th>cartons</th>
                  <th>bottles</th>
                </tr>
              </>
            )}
          </thead>
          <tbody>
            {!showShifts && visibleMachines.length === 0 ? (
              <tr>
                <td colSpan={colCount} style={{ textAlign: 'center', padding: '16px 8px', fontWeight: 700 }}>
                  <div>no data entries for today</div>
                  {latestAvailableDate && latestAvailableDate !== reportDate && (
                    <div className="mt-1.5 text-[11px] font-medium text-slate-600 print:hidden">
                      Latest saved Numbering entries are on {toDisplayDate(latestAvailableDate)}.{' '}
                      <button
                        type="button"
                        onClick={() => onReportDateChange(latestAvailableDate)}
                        className="font-semibold text-blue-700 underline hover:text-blue-900"
                      >
                        Jump to {toDisplayDate(latestAvailableDate)}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ) : visibleMachines.map((machineNo, machineIdx) => {
              const machineData = machines.get(machineNo) ?? { bottleRows: [] };
              const bottleRows = machineData.bottleRows;
              const rowSpan = bottleRows.length * (showShifts ? 2 : 1);

              return (
                <React.Fragment key={`num-rep-mc-${machineNo}`}>
                  {bottleRows.length === 0 ? (
                    <tr>
                      <td className="prm-num-mc">{machineNo}</td>
                      <td className="prm-num-name">&nbsp;</td>
                      {Array.from({ length: colCount - 2 }, (_, idx) => (
                        <td key={`num-rep-mc-${machineNo}-empty-${idx}`}>&nbsp;</td>
                      ))}
                    </tr>
                  ) : bottleRows.map((row, rowIdx) => (
                    <React.Fragment key={`num-rep-mc-${machineNo}-${row.key}`}>
                      <tr>
                        {rowIdx === 0 && (
                          <td className="prm-num-mc" rowSpan={rowSpan}>{machineNo}</td>
                        )}
                        <td className="prm-num-name">{row.bottleName || '\u00a0'}</td>
                        <td>{numDisplay(row.pcsPerPack)}</td>
                        {showShifts && (
                          <>
                            <td>{numDisplay(row.shift1Pack)}</td>
                            <td>{numDisplay(row.shift1Qty)}</td>
                            <td>{numDisplay(row.shift2Pack)}</td>
                            <td>{numDisplay(row.shift2Qty)}</td>
                            <td>{numDisplay(row.shift3Pack)}</td>
                            <td>{numDisplay(row.shift3Qty)}</td>
                          </>
                        )}
                        <td className="prm-num-defect">
                          {row.defect ? (
                            <DefectTags value={row.defect} categoryByName={defectCategoryByName} />
                          ) : '\u00a0'}
                        </td>
                        {!showShifts && (
                          <>
                            <td>{numDisplay(row.openingBalancePack)}</td>
                            <td>{numDisplay(row.openingBalanceQty)}</td>
                            <td>{row.prevBalancePack > 0 || row.prevBalanceQty > 0 ? numDisplay(row.prevBalancePack) : '\u00a0'}</td>
                            <td>{row.prevBalancePack > 0 || row.prevBalanceQty > 0 ? numDisplay(row.prevBalanceQty) : '\u00a0'}</td>
                            <td>{numDisplay(row.totalPack)}</td>
                            <td>{numDisplay(row.totalQty)}</td>
                          </>
                        )}
                        {showShifts && (
                          <>
                            <td>{numDisplay(row.totalQty)}</td>
                            <td>{numDisplay(row.prevBalanceQty)}</td>
                          </>
                        )}
                        <td>{numDisplay(row.todayOkPack)}</td>
                        <td>{numDisplay(row.todayOkQty)}</td>
                        <td>{numDisplay(row.todayRejPack)}</td>
                        <td>{numDisplay(row.todayRejQty)}</td>
                        {!showShifts && <td>{numDisplay(row.completedPack)}</td>}
                        <td>{row.rejPct !== null ? `${row.rejPct.toFixed(1)}%` : '\u00a0'}</td>
                        <td>{row.isFallback ? '\u00a0' : row.cummBalanceQty > 0 ? row.cummBalanceQty : '0'}</td>
                      </tr>
                      {showShifts && (
                        <tr className="prm-num-bottle-gap">
                          <td colSpan={colCount - 1}>&nbsp;</td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}

                  {showShifts && machineIdx < visibleMachines.length - 1 && (
                    <tr className="prm-num-mc-gap">
                      <td colSpan={colCount}>&nbsp;</td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}

            <tr className="prm-num-total">
              <td>&nbsp;</td>
              <td className="prm-num-name">Total</td>
              <td>&nbsp;</td>
              {showShifts && (
                <>
                  <td>{totals.shift1Pack}</td>
                  <td>{totals.shift1Qty}</td>
                  <td>{totals.shift2Pack}</td>
                  <td>{totals.shift2Qty}</td>
                  <td>{totals.shift3Pack}</td>
                  <td>{totals.shift3Qty}</td>
                </>
              )}
              <td>&nbsp;</td>
              {!showShifts && (
                <>
                  <td>{totals.openingBalancePack}</td>
                  <td>{totals.openingBalanceQty}</td>
                  <td>{totals.prevBalancePack}</td>
                  <td>{totals.prevBalanceQty}</td>
                  <td>{totals.totalPack}</td>
                  <td>{totals.totalQty}</td>
                </>
              )}
              {showShifts && (
                <>
                  <td>{totals.totalQty}</td>
                  <td>{totals.prevBalanceQty}</td>
                </>
              )}
              <td>{totals.todayOkPack}</td>
              <td>{totals.todayOkQty}</td>
              <td>{totals.todayRejPack}</td>
              <td>{totals.todayRejQty}</td>
              {!showShifts && <td>{totals.completedPack}</td>}
              <td>{totals.rejPct !== null ? `${totals.rejPct.toFixed(1)}%` : '0.0%'}</td>
              <td>{totals.cummBalanceQty}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="prm-qaf10-signatures">
        <div className="prm-qaf10-signature">Q.A. Executive</div>
        <div className="prm-qaf10-signature">HOD QA</div>
      </div>
      <div className="prm-qaf10-cc">
        cc : Director / Design &amp; Dev. / Mould Workshop / Costing / Warehouse / Glass.
      </div>
    </div>
  );
};

export const DisposalOfNonConformityReportSheet: React.FC<{
  subTab: ReportSubTab;
  onSubTabChange: (next: ReportSubTab) => void;
  reportDate: string;
  onReportDateChange: (nextIso: string) => void;
  reportMonth: string;
  onReportMonthChange: (next: string) => void;
  rows: DisposalReportRow[];
  defectCategoryByName: Map<string, string>;
  loading: boolean;
  loadError: string;
  columns?: ReadonlyArray<{ label: string; width: string }>;
  titlePrefix?: string;
  captionText?: string;
  loadingText?: string;
  emptyText?: string;
  latestAvailableMonth?: string;
}> = ({
  subTab,
  onSubTabChange,
  reportDate,
  onReportDateChange,
  reportMonth,
  onReportMonthChange,
  rows,
  defectCategoryByName,
  loading,
  loadError,
  columns = QAF24_COLUMNS,
  titlePrefix = 'DISPOSAL OF NON CONFORMITY',
  captionText = 'Disposal of Non Conformity (QA-F-24) — SQC / QC Hold / PDI entries.',
  loadingText = 'Loading saved SQC / QC HOLD entries…',
  emptyText,
  latestAvailableMonth = '',
}) => {
  const monthLabel = formatMonthLabel(reportMonth);
  const resolvedEmptyText = emptyText ?? `No SQC / QC Hold / PDI entries for ${monthLabel}.`;
  const totalBoxes = rows.reduce((s, r) => s + r.totalBox, 0);
  const totalQty = rows.reduce((s, r) => s + r.totalQty, 0);
  const okBoxes = rows.reduce((s, r) => s + r.okBox, 0);
  const okQty = rows.reduce((s, r) => s + r.okQty, 0);
  const rejBoxes = rows.reduce((s, r) => s + r.rejBox, 0);
  const rejQty = rows.reduce((s, r) => s + r.rejQty, 0);
  const totalCompletedCartons = roundTo2(rows.reduce((s, r) => s + r.completedCartons, 0));
  const denom = okQty + rejQty;
  const totalRejPct = denom > 0 ? (rejQty / denom) * 100 : 0;
  const fmtPct = (pct: number, hasData: boolean) => (!hasData ? '-' : pct.toFixed(2));

  const n = rows.length;
  // Compact, consistent density for disposal reports (matches numbering-style density across 20-60 rows).
  const density = n > 70
    ? { fontSize: 6.6, cellPadY: 1.2, cellPadX: 2, rowH: 13, headH: 18 }
    : n > 55
      ? { fontSize: 7.2, cellPadY: 1.5, cellPadX: 2.5, rowH: 15, headH: 18 }
      : { fontSize: 7.8, cellPadY: 2, cellPadX: 3, rowH: 17, headH: 20 };
  const { fontSize, cellPadY, cellPadX, rowH, headH } = density;

  const printRowH = Math.max(7, Math.min(16, 520 / Math.max(n, 1)));
  const printFont = Math.max(5.2, Math.min(7.8, printRowH * 0.56));
  const printPadY = Math.max(0.2, Math.min(1.5, printRowH * 0.06));
  const printPadX = Math.max(0.8, Math.min(2.5, cellPadX * 0.7));

  return (
    <div className="prm-qaf10-sheet prm-disposal-sheet">
      <style>{`@page { size: A4 landscape; margin: 0; }
@media print {
  .prm-disposal-sheet { min-height: 0 !important; }
  .prm-disposal-caption { font-size: ${Math.max(printFont - 0.3, 5)}pt !important; margin-bottom: 2px !important; }
  .prm-disposal-grid { font-size: ${printFont}pt !important; line-height: 1.1 !important; width: 100% !important; table-layout: fixed !important; }
  .prm-disposal-grid th, .prm-disposal-grid td {
    font-size: ${printFont}pt !important;
    padding: ${printPadY}px ${printPadX}px !important;
    line-height: 1.1 !important;
    border-color: #000 !important;
    vertical-align: middle !important;
  }
  .prm-disposal-grid thead th { padding: ${printPadY + 0.5}px ${printPadX}px !important; }
  .prm-disposal-grid tbody tr { height: ${printRowH}px !important; }
  .prm-disposal-grid tr { break-inside: avoid; page-break-inside: avoid; }
  .prm-disposal-grid td:nth-child(1),
  .prm-disposal-grid td:nth-child(2),
  .prm-disposal-grid td:nth-child(4),
  .prm-disposal-grid td:nth-child(5),
  .prm-disposal-grid td:nth-child(6),
  .prm-disposal-grid td:nth-child(7),
  .prm-disposal-grid td:nth-child(8),
  .prm-disposal-grid td:nth-child(9),
  .prm-disposal-grid td:nth-child(10),
  .prm-disposal-grid td:nth-child(11),
  .prm-disposal-grid td:nth-child(12),
  .prm-disposal-grid td:nth-child(13),
  .prm-disposal-grid td:nth-child(14) { white-space: nowrap !important; }
  .prm-disposal-grid td:nth-child(3),
  .prm-disposal-grid td:nth-child(15) { white-space: normal !important; overflow-wrap: anywhere !important; }
}`}</style>
      <ReportControlBar
        subTab={subTab}
        onSubTabChange={onSubTabChange}
        reportDate={reportDate}
        onReportDateChange={onReportDateChange}
        reportMonth={reportMonth}
        onReportMonthChange={onReportMonthChange}
        summaryText={`Month: ${monthLabel} · Rows: ${rows.length} · Total Qty: ${totalQty} · OK Qty: ${okQty} · Rej Qty: ${rejQty}`}
      />

      {loading ? (
        <p className="prm-status">{loadingText}</p>
      ) : loadError ? (
        <p className="prm-status prm-status--error">{loadError}</p>
      ) : null}

      <div className="prm-num-caption prm-disposal-caption">
        <span>{captionText}</span>
        <span>Production Month : {monthLabel}</span>
      </div>

      <div className="prm-table-scroll">
        <table className="prm-num-grid prm-disposal-grid" style={{ fontSize: `${fontSize}pt`, lineHeight: 1.15 }}>
          <colgroup>
            {columns.map((col, idx) => (
              <col key={`qaf24-col-${idx}`} style={{ width: col.width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="prm-num-title" colSpan={columns.length} style={{ padding: `${cellPadY + 2}px ${cellPadX}px` }}>
                {titlePrefix} — {monthLabel}
              </th>
            </tr>
            <tr>
              {columns.map((col) => (
                <th key={col.label} style={{ padding: `${cellPadY}px ${cellPadX}px`, height: headH }}>{col.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} style={{ textAlign: 'center', padding: '16px 8px', fontWeight: 700 }}>
                  <div>{resolvedEmptyText}</div>
                  {latestAvailableMonth && latestAvailableMonth !== reportMonth && (
                    <div className="mt-1.5 text-[11px] font-medium text-slate-600 print:hidden">
                      Latest saved entries are in {formatMonthLabel(latestAvailableMonth)}.{' '}
                      <button
                        type="button"
                        onClick={() => onReportMonthChange(latestAvailableMonth)}
                        className="font-semibold text-blue-700 underline hover:text-blue-900"
                      >
                        Jump to {formatMonthLabel(latestAvailableMonth)}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ) : rows.map((row) => (
              <tr key={row.key} style={{ height: rowH }}>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.sr}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{toDisplayDate(row.date)}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'left', verticalAlign: 'middle', whiteSpace: 'normal', overflowWrap: 'anywhere', overflow: 'visible', lineHeight: 1.2 }} title={row.item}>{row.item}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.sqcStock}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.packType || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.pcsPerPack || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.totalBox || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.totalQty || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.okBox || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.okQty || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.rejBox || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.rejQty || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{row.completedCartons || ''}</td>
                <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{fmtPct(row.rejPct, row.okQty + row.rejQty > 0)}</td>
                <td className="prm-disposal-defects" style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'left', verticalAlign: 'middle', whiteSpace: 'normal', overflowWrap: 'anywhere', overflow: 'visible', lineHeight: 1.2 }} title={row.defects}>
                  {row.defects
                    ? <DefectTags value={row.defects} categoryByName={defectCategoryByName} />
                    : '-'}
                </td>
              </tr>
            ))}
            <tr className="prm-num-total" style={{ height: rowH }}>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'left', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>Total</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{totalBoxes}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{totalQty}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{okBoxes}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{okQty}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{rejBoxes}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{rejQty}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{totalCompletedCartons}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{fmtPct(totalRejPct, denom > 0)}</td>
              <td style={{ padding: `${cellPadY}px ${cellPadX}px`, verticalAlign: 'middle' }}></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const REPORT_STYLES = `
/* ── QA-F-10 Combined Report View (Report tab only) ──────────────────────── */
.prm-num-grid thead th,
.prm-qaf10-grid thead th {
  position: sticky;
  top: var(--prm-th-top, var(--prm-sticky-th-top, var(--prm-filter-top)));
  z-index: 20;
  background-clip: padding-box;
  box-shadow: inset 0 -1px 0 #000000;
}
.prm-qaf10-bar {
  position: sticky;
  top: var(--prm-filter-top, 124px);
  z-index: 25;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px 16px; margin-bottom: 12px; padding: 8px 12px;
  border: 1px solid #cbd5e1; border-radius: 8px; background: #f8fafc;
  box-shadow: -24px 0 0 #ffffff, 24px 0 0 #ffffff, 0 -22px 0 #ffffff, 0 2px 0 #ffffff;
}
.prm-qaf10-bar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.prm-qaf10-subtabs {
  display: inline-flex; overflow: hidden; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff;
  margin-right: 4px;
}
.prm-qaf10-subtab {
  height: 28px; padding: 0 11px; border: 0; background: #ffffff; color: #334155;
  font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.prm-qaf10-subtab + .prm-qaf10-subtab { border-left: 1px solid #cbd5e1; }
.prm-qaf10-subtab:hover { background: #f1f5f9; }
.prm-qaf10-subtab--active,
.prm-qaf10-subtab--active:hover { background: #2563eb; color: #ffffff; }
.prm-qaf10-bar-label { font-size: 12px; font-weight: 700; color: #1e293b; }
.prm-qaf10-date-input {
  height: 28px; padding: 0 8px; border: 1px solid #cbd5e1; border-radius: 6px;
  background: #ffffff; color: #0f172a; font: inherit; font-size: 12px; font-weight: 600;
}
.prm-qaf10-date-input:focus { outline: none; border-color: #2563eb; box-shadow: 0 0 0 1px #2563eb; }
.prm-qaf10-nav-btn {
  display: inline-flex; align-items: center; justify-content: center;
  height: 28px; padding: 0 9px; border: 1px solid #cbd5e1; border-radius: 6px;
  background: #ffffff; color: #1e293b; font: inherit; font-size: 12px; font-weight: 600;
  cursor: pointer;
}
.prm-qaf10-nav-btn:hover { background: #eff6ff; border-color: #93c5fd; color: #1d4ed8; }
.prm-qaf10-nav-arrow {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 28px; font-size: 18px; line-height: 1; padding: 0;
}
.prm-qaf10-summary { font-size: 11.5px; font-weight: 600; color: #475569; }
.prm-qaf10-sheet { width: 100%; }
.prm-qaf10-grid {
  width: 100%; border-collapse: collapse; table-layout: fixed;
  font-size: 13px; line-height: 1.25; color: #000000;
}
.prm-qaf10-grid th, .prm-qaf10-grid td {
  border: 1px solid #000000; padding: 4px 5px; text-align: center; vertical-align: middle;
  overflow: hidden; word-break: break-word; color: #000000;
}
.prm-qaf10-grid th { background: #dce6f1; font-weight: 700; }
.prm-qaf10-grid td { font-weight: 700; }
.prm-qaf10-title {
  background: #dce6f1 !important; font-size: 15px; font-weight: 700;
  letter-spacing: 0.02em; text-align: center !important; padding: 6px 8px !important;
}
.prm-qaf10-code {
  background: #dce6f1 !important; font-size: 13px; font-weight: 700;
  text-align: center !important; white-space: nowrap;
}
.prm-qaf10-subtitle {
  background: #dce6f1 !important; font-size: 13px; font-weight: 700;
  text-align: left !important; padding: 4px 8px !important;
}
.prm-qaf10-date {
  background: #dce6f1 !important; font-size: 13px; font-weight: 700;
  text-align: center !important; white-space: nowrap;
}
.prm-qaf10-mc {
  background: #ffffff !important; font-weight: 700; white-space: nowrap;
  text-align: center !important;
}
.prm-qaf10-grid td.prm-qaf10-name { text-align: left !important; font-weight: 700; padding-left: 7px !important; }
.prm-qaf10-grid td.prm-qaf10-reason,
.prm-qaf10-grid td.prm-qaf10-remarks {
  text-align: left !important; white-space: normal !important;
  overflow: visible !important; overflow-wrap: anywhere;
}
.prm-qaf10-bottle-gap td {
  height: 22px; padding: 0 !important; background: #ffffff !important;
}
.prm-qaf10-mc-gap td {
  height: 32px; padding: 0 !important; background: #ffffff !important;
  border-left: 1px solid #000000 !important;
  border-right: 1px solid #000000 !important;
}
.prm-qaf10-total td {
  font-weight: 700; background: #f8fafc !important; padding: 5px 6px !important;
}
.prm-qaf10-section-gap td {
  height: 40px; padding: 0 !important; background: #ffffff !important;
  border: 0 !important; font-size: 0; line-height: 0;
}
.prm-qaf10-qchold-banner td {
  background: #dce6f1 !important; border-color: #000000 !important;
  color: #000000 !important; font-weight: 700; letter-spacing: 0.14em;
  text-align: center !important; padding: 5px 6px !important;
}
.prm-qaf10-qchold-empty td {
  text-align: center !important; font-weight: 700; padding: 5px 6px !important;
}
.prm-qaf10-note-row td {
  background: #ffffff !important; font-size: 10.5px; font-weight: 700;
  text-align: left !important; padding: 5px 8px !important;
}
.prm-qaf10-signatures {
  display: flex; justify-content: space-between; gap: 24px; margin-top: 28px;
}
.prm-qaf10-signature {
  width: 180px; border-top: 1px solid #000000; padding-top: 5px;
  text-align: center; font-size: 11.5px; font-weight: 700; color: #000000;
}
.prm-qaf10-cc { margin-top: 16px; font-size: 10.5px; font-weight: 600; color: #334155; }

/* ── Numbering Report (Report -> Numbering sub-tab) ──────────────────────── */
.prm-num-caption {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline;
  gap: 8px 16px; margin-bottom: 6px; font-size: 12px; font-weight: 700; color: #000000;
}
.prm-num-grid {
  width: 100%; border-collapse: collapse; table-layout: fixed;
  font-size: 11px; line-height: 1.22; color: #000000;
}
.prm-num-grid th, .prm-num-grid td {
  border: 1px solid #000000; padding: 3px 4px; text-align: center; vertical-align: middle;
  overflow: hidden; word-break: break-word; color: #000000;
}
.prm-num-grid th { background: #dce6f1; font-weight: 700; }
.prm-num-grid td { font-weight: 700; }
.prm-num-title { font-size: 13px !important; padding: 5px 8px !important; letter-spacing: 0.02em; }
.prm-num-mc {
  background: #ffffff !important; font-weight: 700; white-space: nowrap; text-align: center !important;
}
.prm-num-grid td.prm-num-name { text-align: left !important; font-weight: 700; padding-left: 6px !important; }
.prm-num-defect {
  text-align: left !important; white-space: normal !important;
  overflow: visible !important; overflow-wrap: anywhere; padding-left: 6px !important;
}
.prm-num-defect .prm-defect-tags,
.prm-disposal-defects .prm-defect-tags { margin: 0; }
.prm-disposal-defects,
.prm-disposal-grid td:nth-child(3) {
  text-align: left !important; white-space: normal !important;
  overflow: visible !important; overflow-wrap: anywhere !important;
}
.prm-num-bottle-gap td { height: 20px; padding: 0 !important; background: #ffffff !important; }
.prm-num-mc-gap td {
  height: 30px; padding: 0 !important; background: #ffffff !important;
  border-left: 1px solid #000000 !important; border-right: 1px solid #000000 !important;
}
.prm-num-total td { font-weight: 700; background: #f8fafc !important; padding: 4px 4px !important; }
.prm-num-report-grid { font-size: 13px; }
.prm-num-report-grid th, .prm-num-report-grid td { font-weight: 700; }
.prm-num-report-title { font-size: 15px !important; }

@media screen {
  .prm-qaf10-sheet {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow-x: clip;
  }
  .prm-qaf10-bar {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
  }
}

@media screen and (max-width: 1024px) {
  .prm-qaf10-bar {
    padding: 6px 8px;
    gap: 6px;
  }
  .prm-qaf10-bar,
  .prm-qaf10-bar-left {
    width: 100%;
    max-width: 100%;
    min-width: 0;
  }
  .prm-qaf10-subtabs {
    display: flex;
    flex-wrap: nowrap;
    width: 100%;
    max-width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: thin;
    margin-right: 0;
  }
  .prm-qaf10-subtab { flex: 0 0 auto; }
  .prm-qaf10-summary {
    width: 100%;
    white-space: normal;
    word-break: break-word;
  }
  .prm-table-scroll .prm-num-grid thead th,
  .prm-table-scroll .prm-qaf10-grid thead th {
    position: sticky;
    top: var(--prm-th-top, 0px);
    z-index: 20;
  }
  .prm-table-scroll > .prm-qaf10-grid {
    width: 1080px !important;
    min-width: 1080px !important;
    max-width: none !important;
  }
  .prm-table-scroll > .prm-num-grid,
  .prm-table-scroll > .prm-disposal-grid {
    width: 1320px !important;
    min-width: 1320px !important;
    max-width: none !important;
  }
  .prm-num-grid th,
  .prm-num-grid td,
  .prm-qaf10-grid th,
  .prm-qaf10-grid td {
    white-space: nowrap;
  }
  .prm-num-grid td.prm-num-name,
  .prm-num-grid td.prm-num-defect,
  .prm-qaf10-grid td.prm-qaf10-name,
  .prm-qaf10-grid td.prm-qaf10-reason,
  .prm-qaf10-grid td.prm-qaf10-remarks,
  .prm-disposal-grid td.prm-disposal-defects {
    white-space: normal;
    word-break: normal;
    overflow-wrap: break-word;
  }
}

@media screen and (min-width: 768px) and (max-width: 1024px) {
  .prm-qaf10-grid th:nth-child(1),
  .prm-qaf10-grid td:nth-child(1) {
    position: sticky;
    left: 0;
    z-index: 6;
    min-width: 52px;
    background: #ffffff;
  }
  .prm-qaf10-grid th:nth-child(2),
  .prm-qaf10-grid td:nth-child(2) {
    position: sticky;
    left: 52px;
    z-index: 6;
    min-width: 170px;
    background: #ffffff;
  }
  .prm-qaf10-grid thead th:nth-child(1),
  .prm-qaf10-grid thead th:nth-child(2) {
    z-index: 30;
    background: #dce6f1;
  }
  .prm-qaf10-grid td.prm-qaf10-mc { background: #ffffff !important; }

  .prm-num-grid thead tr:nth-child(-n+2) th:nth-child(1),
  .prm-num-grid tbody td:nth-child(1) {
    position: sticky;
    left: 0;
    z-index: 6;
    min-width: 52px;
    background: #ffffff;
  }
  .prm-num-grid thead tr:nth-child(-n+2) th:nth-child(2),
  .prm-num-grid tbody td:nth-child(2) {
    position: sticky;
    left: 52px;
    z-index: 6;
    min-width: 180px;
    background: #ffffff;
  }
  .prm-num-grid thead tr:nth-child(-n+2) th:nth-child(1),
  .prm-num-grid thead tr:nth-child(-n+2) th:nth-child(2) {
    z-index: 30;
    background: #dce6f1;
  }
  .prm-num-grid td.prm-num-mc { background: #ffffff !important; }
}

@media screen and (max-width: 767px) {
  .prm-qaf10-bar { position: static; box-shadow: none; }
}

@media print {
  .prm-qaf10-bar,
  .prm-num-grid thead, .prm-num-grid thead th,
  .prm-qaf10-grid thead, .prm-qaf10-grid thead th {
    position: static !important;
    top: auto !important;
    box-shadow: none !important;
  }
  .prm-qaf10-bar { display: none !important; }
  .prm-qaf10-sheet {
    display: flex !important; flex-direction: column !important;
    min-height: calc(100vh - 21mm) !important;
  }
  .prm-qaf10-grid { font-size: 8.5pt !important; line-height: 1.2 !important; }
  .prm-qaf10-grid th, .prm-qaf10-grid td {
    border-color: #000000 !important; padding: 3px 4px !important;
  }
  .prm-qaf10-title { font-size: 12.5pt !important; }
  .prm-qaf10-subtitle, .prm-qaf10-date, .prm-qaf10-code { font-size: 9pt !important; }
  .prm-qaf10-bottle-gap td { height: 16px !important; padding: 0 !important; }
  .prm-qaf10-mc-gap td { height: 24px !important; padding: 0 !important; }
  .prm-qaf10-section-gap td { height: 36px !important; padding: 0 !important; border: 0 !important; }
  .prm-qaf10-signatures { margin-top: 18px !important; break-inside: avoid; page-break-inside: avoid; }
  .prm-qaf10-cc { margin-top: auto !important; padding-top: 10px !important; break-inside: avoid; page-break-inside: avoid; }
  .prm-qaf10-grid tr { break-inside: avoid; page-break-inside: avoid; }
  .prm-num-caption { font-size: 9pt !important; margin-bottom: 4px !important; }
  .prm-num-grid { font-size: 7.5pt !important; line-height: 1.15 !important; }
  .prm-num-grid th, .prm-num-grid td { border-color: #000000 !important; padding: 2px 3px !important; }
  .prm-num-title { font-size: 11pt !important; padding: 3px 6px !important; }
  .prm-num-bottle-gap td { height: 14px !important; padding: 0 !important; }
  .prm-num-mc-gap td { height: 22px !important; padding: 0 !important; }
  .prm-num-grid tr { break-inside: avoid; page-break-inside: avoid; }
}
`;

export interface ResortingReportsSectionProps {
  subTab: ReportSubTab;
  onSubTabChange: (next: ReportSubTab) => void;
  reportDate: string;
  onReportDateChange: (nextIso: string) => void;
  reportMonth: string;
  onReportMonthChange: (next: string) => void;
  reportData: ResortingReportsDataBundle;
  defectCategoryByName: Map<string, string>;
  loading: boolean;
  loadError: string;
}

export const ResortingReportsSection: React.FC<ResortingReportsSectionProps> = ({
  subTab,
  onSubTabChange,
  reportDate,
  onReportDateChange,
  reportMonth,
  onReportMonthChange,
  reportData,
  defectCategoryByName,
  loading,
  loadError,
}) => {
  const {
    qaf10ReportData,
    numberingReportSheetData,
    disposalReportData,
    disposalNumberingReportData,
    latestSqcQcDate,
    latestNumberingDate,
    latestDisposalMonth,
    latestDisposalNumberingMonth,
  } = reportData;

  return (
    <>
      <style>{REPORT_STYLES}</style>
      {subTab === 'sqc_qc' && (
        <QaF10ReportSheet
          subTab={subTab}
          onSubTabChange={onSubTabChange}
          reportDate={reportDate}
          onReportDateChange={onReportDateChange}
          machineGroups={qaf10ReportData.machineGroups}
          qcHolds={qaf10ReportData.qcHolds}
          totalPacks={qaf10ReportData.totalPacks}
          totalQty={qaf10ReportData.totalQty}
          sqcCount={qaf10ReportData.sqcCount}
          defectCategoryByName={defectCategoryByName}
          loading={loading}
          loadError={loadError}
          latestAvailableDate={latestSqcQcDate}
        />
      )}
      {subTab === 'daily_numbering' && (
        <NumberingReportSheet
          subTab={subTab}
          onSubTabChange={onSubTabChange}
          reportDate={reportDate}
          onReportDateChange={onReportDateChange}
          machines={numberingReportSheetData.machines}
          totals={numberingReportSheetData.totals}
          bottleCount={numberingReportSheetData.bottleCount}
          defectCategoryByName={defectCategoryByName}
          loading={loading}
          loadError={loadError}
          showShifts={false}
          latestAvailableDate={latestNumberingDate}
        />
      )}
      {subTab === 'disposal' && (
        <DisposalOfNonConformityReportSheet
          subTab={subTab}
          onSubTabChange={onSubTabChange}
          reportDate={reportDate}
          onReportDateChange={onReportDateChange}
          reportMonth={reportMonth}
          onReportMonthChange={onReportMonthChange}
          rows={disposalReportData}
          defectCategoryByName={defectCategoryByName}
          loading={loading}
          loadError={loadError}
          latestAvailableMonth={latestDisposalMonth}
        />
      )}
      {subTab === 'disposal_numbering' && (
        <DisposalOfNonConformityReportSheet
          subTab={subTab}
          onSubTabChange={onSubTabChange}
          reportDate={reportDate}
          onReportDateChange={onReportDateChange}
          reportMonth={reportMonth}
          onReportMonthChange={onReportMonthChange}
          rows={disposalNumberingReportData}
          defectCategoryByName={defectCategoryByName}
          loading={loading}
          loadError={loadError}
          columns={DISPOSAL_NUMBERING_COLUMNS}
          titlePrefix="DISPOSAL OF NUMBERING"
          captionText="Disposal of Numbering — Completed Numbering entries."
          loadingText="Loading saved NUMBERING entries…"
          emptyText={`No completed Numbering entries for ${formatMonthLabel(reportMonth)}.`}
          latestAvailableMonth={latestDisposalNumberingMonth}
        />
      )}
    </>
  );
};

export const ReportsView = ResortingReportsSection;

export interface ExportResortingReportParams {
  reportSubTab: ReportSubTab;
  reportDate: string;
  reportMonth: string;
  reportData: ResortingReportsDataBundle;
}

export const exportResortingReportToExcel = async ({
  reportSubTab,
  reportDate,
  reportMonth,
  reportData,
}: ExportResortingReportParams): Promise<void> => {
  const {
    qaf10ReportData,
    numberingReportSheetData,
    disposalReportData,
    disposalNumberingReportData,
  } = reportData;

  if (reportSubTab === 'disposal' || reportSubTab === 'disposal_numbering') {
    const isNumberingDisposal = reportSubTab === 'disposal_numbering';
    const exportRows = isNumberingDisposal ? disposalNumberingReportData : disposalReportData;
    const columns = isNumberingDisposal ? DISPOSAL_NUMBERING_COLUMNS : QAF24_COLUMNS;
    const reportLabel = isNumberingDisposal ? 'Disposal of Numbering' : 'Disposal of Non Conformity';
    const headingLabel = isNumberingDisposal ? 'DISPOSAL OF NUMBERING' : 'DISPOSAL OF NON CONFORMITY';
    const filePrefix = isNumberingDisposal ? 'Disposal_of_Numbering' : 'Disposal_of_Non_Conformity';
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet(reportLabel);
      const border = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' },
      };
      const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F1' } };
      const colCount = columns.length;
      const monthLabel = formatMonthLabel(reportMonth);
      const numOrBlank = (n: number) => (n > 0 ? n : '');
      const fmtPct = (pct: number, hasData: boolean) => (!hasData ? '-' : pct.toFixed(2));

      sheet.mergeCells(1, 1, 1, colCount);
      const caption = sheet.getCell(1, 1);
      caption.value = `${headingLabel} — Production Month: ${monthLabel}`;
      caption.font = { bold: true, size: 12, name: 'Calibri' };
      caption.alignment = { horizontal: 'center', vertical: 'middle' };
      caption.fill = headerFill;
      for (let c = 1; c <= colCount; c += 1) sheet.getCell(1, c).border = border;
      sheet.getRow(1).height = 24;

      const head = sheet.addRow(columns.map((c) => c.label));
      head.height = 26;
      head.eachCell({ includeEmpty: true }, (cell: any) => {
        cell.font = { bold: true, size: 9.5, name: 'Calibri' };
        cell.fill = headerFill;
        cell.border = border;
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      });

      exportRows.forEach((row) => {
        const r = sheet.addRow([
          row.sr,
          toDisplayDate(row.date),
          row.item,
          row.sqcStock,
          row.packType || '',
          numOrBlank(row.pcsPerPack),
          numOrBlank(row.totalBox),
          numOrBlank(row.totalQty),
          numOrBlank(row.okBox),
          numOrBlank(row.okQty),
          numOrBlank(row.rejBox),
          numOrBlank(row.rejQty),
          numOrBlank(row.completedCartons),
          fmtPct(row.rejPct, row.okQty + row.rejQty > 0),
          row.defects || '-',
        ]);
        r.height = 18;
        r.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
          cell.border = border;
          cell.font = { bold: true, size: 9, name: 'Calibri' };
          const isWrappedText = colNum === 3 || colNum === 15;
          cell.alignment = {
            horizontal: isWrappedText ? 'left' : 'center',
            vertical: 'middle',
            wrapText: isWrappedText,
          };
        });
      });

      const totalBoxes = exportRows.reduce((s, r) => s + r.totalBox, 0);
      const totalQty = exportRows.reduce((s, r) => s + r.totalQty, 0);
      const okBoxes = exportRows.reduce((s, r) => s + r.okBox, 0);
      const okQty = exportRows.reduce((s, r) => s + r.okQty, 0);
      const rejBoxes = exportRows.reduce((s, r) => s + r.rejBox, 0);
      const rejQty = exportRows.reduce((s, r) => s + r.rejQty, 0);
      const completedCartons = roundTo2(exportRows.reduce((s, r) => s + r.completedCartons, 0));
      const totalDenom = okQty + rejQty;
      const totalRow = sheet.addRow([
        '', 'Total', '', '', '', '',
        totalBoxes, totalQty, okBoxes, okQty, rejBoxes, rejQty, completedCartons,
        fmtPct(totalDenom > 0 ? (rejQty / totalDenom) * 100 : 0, totalDenom > 0),
        '',
      ]);
      totalRow.height = 20;
      totalRow.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
        cell.border = border;
        cell.font = { bold: true, size: 9.5, name: 'Calibri' };
        cell.fill = headerFill;
        cell.alignment = { horizontal: colNum === 2 ? 'left' : 'center', vertical: 'middle', wrapText: false };
      });

      // Same column widths for both Disposal and Disposal of Numbering to keep layout consistent.
      const qaf24Widths = [5, 12, 24, 9, 8, 7, 8, 9, 7, 9, 7, 9, 9, 7, 30];
      qaf24Widths.forEach((width, idx) => {
        sheet.getColumn(idx + 1).width = width;
      });
      sheet.properties.pageSetUpPr = { fitToPage: true };
      sheet.pageSetup = {
        orientation: 'landscape',
        paperSize: 9,
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 1,
        margins: { left: 0.2, right: 0.2, top: 0.3, bottom: 0.3, header: 0.1, footer: 0.1 },
      };

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${filePrefix}_${monthLabel.replace(' - ', '_')}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast.success(`${reportLabel} exported successfully`, { duration: 2000 });
    } catch (err) {
      console.error(`Failed to export ${reportLabel}:`, err);
      toast.error(`Could not export ${reportLabel}.`);
    }
    return;
  }

  if (reportSubTab === 'daily_numbering') {
    const showShifts = false;
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet(showShifts ? 'Numbering Report' : 'Daily Numbering Report');
      const displayDate = toDisplayDate(reportDate);
      const border = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' },
      };
      const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F1' } };
      const shiftFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      const colCount = showShifts ? NUMBERING_REPORT_COLUMNS.length : DAILY_NUMBERING_REPORT_COLUMNS.length;
      const defectCol = showShifts ? 10 : 4;
      const numOrEmpty = (n: number): number | '' => (n > 0 ? n : '');

      sheet.mergeCells(1, 1, 1, colCount - 3);
      sheet.getCell(1, 1).value = 'Please find below the Daily Report of Bottles kept aside for Pallet Sorting. ( Numbering).';
      sheet.getCell(1, 1).font = { bold: true, size: 11, name: 'Calibri' };
      sheet.getCell(1, 1).alignment = { horizontal: 'left', vertical: 'middle' };
      sheet.mergeCells(1, colCount - 2, 1, colCount);
      sheet.getCell(1, colCount - 2).value = `Date : ${displayDate}`;
      sheet.getCell(1, colCount - 2).font = { bold: true, size: 11, name: 'Calibri' };
      sheet.getCell(1, colCount - 2).alignment = { horizontal: 'right', vertical: 'middle' };
      sheet.getRow(1).height = 20;

      sheet.mergeCells(2, 1, 2, colCount);
      sheet.getCell(2, 1).value = showShifts ? 'NUMBERING REPORT' : 'DAILY NUMBERING REPORT';
      sheet.getCell(2, 1).font = { bold: true, size: 13, name: 'Calibri' };
      sheet.getCell(2, 1).alignment = { horizontal: 'center', vertical: 'middle' };
      sheet.getCell(2, 1).fill = headerFill;
      for (let c = 1; c <= colCount; c += 1) sheet.getCell(2, c).border = border;
      sheet.getRow(2).height = 22;

      if (showShifts) {
        sheet.addRow([
          'M/c.', 'Bottle Name', 'Pcs / pack',
          'Shift wise ( Packets and Qty.)', '', '', '', '', '',
          'Defect',
          'Total Qty.', 'Previous Balance Qty.', 'Today OK Pack', 'Today OK Qty',
          'Today Rej. Pack', 'Today Rej. Qty', '%', 'Cumm. Balance Qty.',
        ]);
        sheet.addRow([
          '', '', '',
          'I', '', 'II', '', 'III', '',
          '', '', '', '', '', '', '', '', '',
        ]);
        sheet.addRow([
          '', '', '',
          'Pack', 'Qty.', 'Pack', 'Qty.', 'Pack', 'Qty.',
          '', '', '', '', '', '', '', '', '',
        ]);
        [1, 2, 3, 10, 11, 12, 13, 14, 15, 16, 17, 18].forEach((c) => sheet.mergeCells(3, c, 5, c));
        sheet.mergeCells(3, 4, 3, 9);
        sheet.mergeCells(4, 4, 4, 5);
        sheet.mergeCells(4, 6, 4, 7);
        sheet.mergeCells(4, 8, 4, 9);
        for (let r = 3; r <= 5; r += 1) {
          sheet.getRow(r).height = 19;
          for (let c = 1; c <= colCount; c += 1) {
            const cell = sheet.getCell(r, c);
            cell.font = { bold: true, size: 9.5, name: 'Calibri' };
            cell.fill = headerFill;
            cell.border = border;
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          }
        }
      } else {
        sheet.addRow([
          'M/c.', 'Bottle Name', 'Pcs / pack', 'Defect',
          'Opening balance', '', 'Previous Balance Qty.', '', 'Total Qty.', '',
          'Today OK Pack', 'Today OK Qty', 'Today Rej. Pack', 'Today Rej. Qty',
          'Completed', '%', 'Cumm. Balance Qty.',
        ]);
        sheet.addRow([
          '', '', '', '',
          'cartons', 'bottles', 'cartons', 'bottles', 'cartons', 'bottles',
          '', '', '', '', '', '', '',
        ]);
        [1, 2, 3, 4, 11, 12, 13, 14, 15, 16, 17].forEach((c) => sheet.mergeCells(3, c, 4, c));
        sheet.mergeCells(3, 5, 3, 6);
        sheet.mergeCells(3, 7, 3, 8);
        sheet.mergeCells(3, 9, 3, 10);
        for (let r = 3; r <= 4; r += 1) {
          sheet.getRow(r).height = 20;
          for (let c = 1; c <= colCount; c += 1) {
            const cell = sheet.getCell(r, c);
            cell.font = { bold: true, size: 9.5, name: 'Calibri' };
            cell.fill = headerFill;
            cell.border = border;
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          }
        }
      }

      const exportMachines = showShifts
        ? MACHINE_NUMBERS
        : MACHINE_NUMBERS.filter((machineNo) => (numberingReportSheetData.machines.get(machineNo)?.bottleRows.length ?? 0) > 0);

      if (!showShifts && exportMachines.length === 0) {
        const emptyRow = sheet.addRow(['no data entries for today']);
        sheet.mergeCells(emptyRow.number, 1, emptyRow.number, colCount);
        emptyRow.height = 22;
        for (let c = 1; c <= colCount; c += 1) {
          const cell = emptyRow.getCell(c);
          cell.border = border;
          cell.font = { bold: true, size: 10, name: 'Calibri' };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        }
      } else {
        exportMachines.forEach((machineNo, machineIdx) => {
          const machineData = numberingReportSheetData.machines.get(machineNo) ?? {
            bottleRows: [],
          };
          const startExcelRow = sheet.rowCount + 1;
          if (machineData.bottleRows.length === 0) {
            const r = sheet.addRow(new Array(colCount).fill(''));
            r.getCell(1).value = machineNo;
            r.height = 19;
            r.eachCell({ includeEmpty: true }, (cell: any) => {
              cell.border = border;
              cell.font = { bold: true, size: 9.5, name: 'Calibri' };
              cell.alignment = { horizontal: 'center', vertical: 'middle' };
            });
          }
          machineData.bottleRows.forEach((row, rowIdx) => {
            const rowValues = [
              rowIdx === 0 ? machineNo : '',
              row.bottleName,
              numOrEmpty(row.pcsPerPack),
              ...(showShifts
                ? [
                  numOrEmpty(row.shift1Pack),
                  numOrEmpty(row.shift1Qty),
                  numOrEmpty(row.shift2Pack),
                  numOrEmpty(row.shift2Qty),
                  numOrEmpty(row.shift3Pack),
                  numOrEmpty(row.shift3Qty),
                ]
                : []),
              row.defect || '',
              ...(showShifts
                ? [numOrEmpty(row.totalQty), numOrEmpty(row.prevBalanceQty)]
                : [
                  numOrEmpty(row.openingBalancePack),
                  numOrEmpty(row.openingBalanceQty),
                  row.prevBalancePack > 0 || row.prevBalanceQty > 0 ? numOrEmpty(row.prevBalancePack) : '',
                  row.prevBalancePack > 0 || row.prevBalanceQty > 0 ? numOrEmpty(row.prevBalanceQty) : '',
                  numOrEmpty(row.totalPack),
                  numOrEmpty(row.totalQty),
                ]),
              numOrEmpty(row.todayOkPack),
              numOrEmpty(row.todayOkQty),
              numOrEmpty(row.todayRejPack),
              numOrEmpty(row.todayRejQty),
              ...(showShifts ? [] : [numOrEmpty(row.completedPack)]),
              row.rejPct !== null ? `${row.rejPct.toFixed(1)}%` : '',
              row.isFallback ? '' : row.cummBalanceQty,
            ];
            const r = sheet.addRow(rowValues);
            r.height = 19;
            r.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
              cell.border = border;
              cell.font = { bold: true, size: 9.5, name: 'Calibri' };
              cell.alignment = {
                horizontal: colNum === 2 || colNum === defectCol ? 'left' : 'center',
                vertical: 'middle',
                wrapText: true,
              };
            });
            const gap = sheet.addRow(new Array(colCount).fill(''));
            gap.height = 16;
            gap.eachCell({ includeEmpty: true }, (cell: any) => { cell.border = border; });
            sheet.mergeCells(gap.number, 2, gap.number, colCount);
          });

          const endExcelRow = sheet.rowCount;
          if (endExcelRow > startExcelRow) {
            sheet.mergeCells(startExcelRow, 1, endExcelRow, 1);
          }

          if (machineIdx < exportMachines.length - 1) {
            const sep = sheet.addRow(new Array(colCount).fill(''));
            sep.height = 26;
            sep.eachCell({ includeEmpty: true }, (cell: any) => { cell.border = border; });
            sheet.mergeCells(sep.number, 1, sep.number, colCount);
          }
        });
      }

      const t = numberingReportSheetData.totals;
      const totalRow = sheet.addRow([
        '', 'Total', '',
        ...(showShifts
          ? [
            t.shift1Pack, t.shift1Qty,
            t.shift2Pack, t.shift2Qty,
            t.shift3Pack, t.shift3Qty,
          ]
          : []),
        '',
        ...(showShifts
          ? [t.totalQty, t.prevBalanceQty]
          : [
            t.openingBalancePack,
            t.openingBalanceQty,
            t.prevBalancePack,
            t.prevBalanceQty,
            t.totalPack,
            t.totalQty,
          ]),
        t.todayOkPack, t.todayOkQty,
        t.todayRejPack, t.todayRejQty,
        ...(showShifts ? [] : [t.completedPack]),
        t.rejPct !== null ? `${t.rejPct.toFixed(1)}%` : '0.0%',
        t.cummBalanceQty,
      ]);
      totalRow.height = 21;
      totalRow.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
        cell.font = { bold: true, size: 10, name: 'Calibri' };
        cell.border = border;
        cell.fill = shiftFill;
        cell.alignment = { horizontal: colNum === 2 ? 'left' : 'center', vertical: 'middle' };
      });

      sheet.addRow([]).height = 18;
      const signRow = sheet.addRow([]);
      signRow.getCell(1).value = 'Q.A. Executive';
      signRow.getCell(colCount - 2).value = 'HOD QA';
      sheet.mergeCells(signRow.number, 1, signRow.number, 3);
      sheet.mergeCells(signRow.number, colCount - 2, signRow.number, colCount);
      signRow.getCell(1).font = { bold: true, size: 10.5, name: 'Calibri' };
      signRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
      signRow.getCell(colCount - 2).font = { bold: true, size: 10.5, name: 'Calibri' };
      signRow.getCell(colCount - 2).alignment = { horizontal: 'right', vertical: 'middle' };
      const ccRow = sheet.addRow(['cc : Director / Design & Dev. / Mould Workshop / Costing / Warehouse / Glass.']);
      sheet.mergeCells(ccRow.number, 1, ccRow.number, colCount);
      ccRow.getCell(1).font = { size: 9.5, name: 'Calibri' };

      sheet.columns = showShifts
        ? [
          { width: 5 }, { width: 22 }, { width: 8 },
          { width: 7 }, { width: 8 }, { width: 7 }, { width: 8 }, { width: 7 }, { width: 8 },
          { width: 24 },
          { width: 9 }, { width: 11 }, { width: 9 }, { width: 10 }, { width: 9 }, { width: 10 },
          { width: 7 }, { width: 11 },
        ]
        : [
          { width: 5 }, { width: 22 }, { width: 8 }, { width: 22 },
          { width: 9 }, { width: 10 }, { width: 9 }, { width: 10 },
          { width: 9 }, { width: 10 }, { width: 9 }, { width: 10 },
          { width: 9 }, { width: 10 }, { width: 10 }, { width: 7 }, { width: 12 },
        ];
      sheet.pageSetup = {
        orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
        paperSize: 9, printTitlesRow: showShifts ? '3:5' : '3:4',
        margins: { left: 0.2, right: 0.2, top: 0.3, bottom: 0.3, header: 0.1, footer: 0.1 },
      };
      sheet.properties.pageSetUpPr = { fitToPage: true };
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${showShifts ? 'Numbering_Report' : 'Daily_Numbering_Report'}_${reportDate.replace(/-/g, '')}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Failed to export Numbering report:', err);
    }
    return;
  }

  try {
    const exceljsModule: any = await import('exceljs');
    const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('QA-F-10');
    const displayDate = toDisplayDate(reportDate);
    const border = {
      top: { style: 'thin' }, left: { style: 'thin' },
      bottom: { style: 'thin' }, right: { style: 'thin' },
    };
    const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCE6F1' } };

    sheet.mergeCells('A1:J1');
    sheet.getCell('A1').value = 'REPORT OF NON CONFORMING MATERIALS';
    sheet.getCell('A1').font = { bold: true, size: 14, name: 'Calibri' };
    sheet.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.getCell('A1').fill = headerFill;
    sheet.getCell('K1').value = 'QA-F-10';
    sheet.getCell('K1').font = { bold: true, size: 11, name: 'Calibri' };
    sheet.getCell('K1').alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.getCell('K1').fill = headerFill;
    for (let c = 1; c <= 11; c += 1) sheet.getCell(1, c).border = border;
    sheet.getRow(1).height = 24;

    sheet.mergeCells('A2:J2');
    sheet.getCell('A2').value = 'Material kept aside for Resorting. ( SQC/QC Hold).';
    sheet.getCell('A2').font = { bold: true, size: 11, name: 'Calibri' };
    sheet.getCell('A2').alignment = { horizontal: 'left', vertical: 'middle' };
    sheet.getCell('A2').fill = headerFill;
    sheet.getCell('K2').value = displayDate;
    sheet.getCell('K2').font = { bold: true, size: 11, name: 'Calibri' };
    sheet.getCell('K2').alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.getCell('K2').fill = headerFill;
    for (let c = 1; c <= 11; c += 1) sheet.getCell(2, c).border = border;
    sheet.getRow(2).height = 20;

    const headRow = sheet.addRow(QAF10_COLUMNS.map((c) => c.label));
    headRow.height = 22;
    headRow.eachCell((cell: any) => {
      cell.font = { bold: true, size: 10.5, name: 'Calibri' };
      cell.fill = headerFill;
      cell.border = border;
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    });

    const visibleSqcMachines = MACHINE_NUMBERS.filter(
      (machineNo) => (qaf10ReportData.machineGroups.get(machineNo)?.length ?? 0) > 0
    );
    const hasAnyEntries = visibleSqcMachines.length > 0 || qaf10ReportData.qcHolds.length > 0;

    if (!hasAnyEntries) {
      const emptyRow = sheet.addRow(['no data entries for today']);
      sheet.mergeCells(emptyRow.number, 1, emptyRow.number, 11);
      emptyRow.height = 22;
      for (let c = 1; c <= 11; c += 1) {
        const cell = emptyRow.getCell(c);
        cell.border = border;
        cell.font = { bold: true, size: 10, name: 'Calibri' };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    } else {
      visibleSqcMachines.forEach((machineNo, machineIdx) => {
        const bottleGroups = qaf10ReportData.machineGroups.get(machineNo) ?? [];
        const startExcelRow = sheet.rowCount + 1;
        bottleGroups.forEach((group, groupIdx) => {
          if (groupIdx > 0) {
            const gap = sheet.addRow(['', '', '', '', '', '', '', '', '', '', '']);
            gap.height = 18;
            gap.eachCell({ includeEmpty: true }, (cell: any) => { cell.border = border; });
            sheet.mergeCells(gap.number, 2, gap.number, 11);
          }
          group.rows.forEach((row, rowIdx) => {
            const active = !row.isZero && (row.packs > 0 || row.qty > 0);
            const r = sheet.addRow([
              groupIdx === 0 && rowIdx === 0 ? `${machineNo}` : '',
              qaf10BottleLabel(row),
              active && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : '',
              !row.isZero ? blankOr(row.lotNo) : '',
              active && row.pcsPerPack > 0 ? row.pcsPerPack : '',
              active && row.packs > 0 ? row.packs : '',
              active && row.qty > 0 ? row.qty : '',
              !row.isZero ? row.reason : '',
              !row.isZero ? row.cav : '',
              !row.isZero ? row.sec : '',
              !row.isZero ? row.remarks : '',
            ]);
            r.height = 20;
            r.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
              cell.border = border;
              cell.font = { bold: true, size: 10, name: 'Calibri' };
              cell.alignment = {
                horizontal: colNum === 2 || colNum === 8 || colNum === 11 ? 'left' : 'center',
                vertical: 'middle',
                wrapText: true,
              };
            });
          });
        });
        const endExcelRow = sheet.rowCount;
        if (endExcelRow > startExcelRow) {
          sheet.mergeCells(startExcelRow, 1, endExcelRow, 1);
        }
        if (machineIdx < visibleSqcMachines.length - 1) {
          const sep = sheet.addRow(['', '', '', '', '', '', '', '', '', '', '']);
          sep.height = 28;
          sep.eachCell({ includeEmpty: true }, (cell: any) => { cell.border = border; });
          sheet.mergeCells(sep.number, 1, sep.number, 11);
        }
      });

      const totalRow = sheet.addRow([
        'Total', '', '', '', '',
        qaf10ReportData.totalPacks,
        qaf10ReportData.totalQty,
        '', '', '', '',
      ]);
      sheet.mergeCells(totalRow.number, 1, totalRow.number, 5);
      totalRow.height = 22;
      totalRow.eachCell({ includeEmpty: true }, (cell: any) => {
        cell.font = { bold: true, size: 10.5, name: 'Calibri' };
        cell.border = border;
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      });
      totalRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

      const sectionGap = sheet.addRow(['']);
      sheet.mergeCells(sectionGap.number, 1, sectionGap.number, 11);
      sectionGap.height = 33;

      const holdHead = sheet.addRow(['QC HOLD']);
      sheet.mergeCells(holdHead.number, 1, holdHead.number, 11);
      holdHead.height = 20;
      for (let c = 1; c <= 11; c += 1) {
        const cell = sheet.getCell(holdHead.number, c);
        cell.font = { bold: true, size: 10.5, name: 'Calibri' };
        cell.fill = headerFill;
        cell.border = border;
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
      if (qaf10ReportData.qcHolds.length === 0) {
        const r = sheet.addRow(['Nil']);
        sheet.mergeCells(r.number, 1, r.number, 11);
        for (let c = 1; c <= 11; c += 1) {
          const cell = sheet.getCell(r.number, c);
          cell.border = border;
          cell.font = { bold: true, size: 10, name: 'Calibri' };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        }
      } else {
        qaf10ReportData.qcHolds.forEach((hold) => {
          const r = sheet.addRow([
            `${hold.machineNo}`,
            hold.jobName || '',
            hold.shift ? ROMAN_SHIFT[hold.shift] || String(hold.shift) : '',
            blankOr(hold.lotNo),
            hold.pcsPerPack > 0 ? hold.pcsPerPack : '',
            hold.packs > 0 ? hold.packs : '',
            hold.qty > 0 ? hold.qty : '',
            hold.defects || '',
            hold.mould || '',
            hold.section || '',
            hold.remarks || '',
          ]);
          r.height = 20;
          r.eachCell({ includeEmpty: true }, (cell: any, colNum: number) => {
            cell.border = border;
            cell.font = { bold: colNum === 1 || colNum === 2, size: 10, name: 'Calibri' };
            cell.alignment = {
              horizontal: colNum === 2 || colNum === 8 || colNum === 11 ? 'left' : 'center',
              vertical: 'middle',
              wrapText: true,
            };
          });
        });
      }
    }
    const noteRow = sheet.addRow(['Note : Amber colour of the bottle is within specification.']);
    sheet.mergeCells(noteRow.number, 1, noteRow.number, 11);
    for (let c = 1; c <= 11; c += 1) {
      const cell = sheet.getCell(noteRow.number, c);
      cell.border = border;
      cell.font = { bold: true, size: 10, name: 'Calibri' };
    }
    sheet.addRow([]).height = 20;
    const signRow = sheet.addRow(['Q.A. Executive', '', '', '', '', '', '', '', '', 'HOD QA', '']);
    sheet.mergeCells(signRow.number, 1, signRow.number, 3);
    sheet.mergeCells(signRow.number, 10, signRow.number, 11);
    signRow.getCell(1).font = { bold: true, size: 10.5, name: 'Calibri' };
    signRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
    signRow.getCell(10).font = { bold: true, size: 10.5, name: 'Calibri' };
    signRow.getCell(10).alignment = { horizontal: 'right', vertical: 'middle' };

    sheet.columns = [
      { width: 9 }, { width: 22 }, { width: 7 }, { width: 8 }, { width: 10 },
      { width: 8 }, { width: 9 }, { width: 28 }, { width: 10 }, { width: 9 }, { width: 22 },
    ];
    sheet.pageSetup = {
      orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      paperSize: 9, printTitlesRow: '3:3',
    };
    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `QA_F_10_${reportDate.replace(/-/g, '')}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    console.error('Failed to export QA-F-10 report:', err);
  }
};
