import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardList, Clock, LayoutDashboard, RefreshCw, Snowflake, X } from 'lucide-react';
import { toast, Toaster } from 'sonner';
import { qualityRepository, type HourlyHotEndHydrateResponse, type HourlyHotEndRealtimeEvent } from '../../services/qualityRepository';
import { repackingRepository, type EmployeeItem } from '../../services/repackingRepository';
import { notificationsRepository } from '../../services/notificationsRepository';
import { getPushStatusSummary, type PushStatusSummary } from '../../utils/pushNotifications';
import {
  groupDefectsByType,
  styleForDefectCategory,
  type DefectGroup,
} from '../../utils/defectCategories';
import { useERP } from '../../context/ERPContext';
import {
  DEFAULT_MACHINE_CONFIGS,
  MachineView,
  type GobCell,
  type MachineConfig,
  type MachineViewLastUpdatedAlert,
  type SectionRow,
} from './MachineView';

type TopTab = 'machine-view' | 'hourly-hot-end' | 'hot-end' | 'cold-end';
type MachineId = 1 | 2 | 3 | 4;
type SaveStatus = { kind: 'idle' | 'draft' | 'submitted' | 'exported' | 'error'; message: string };

interface RowValues {
  checks: Record<string, string>;
  eff: string;
  weightF: string;
  weightR: string;
  remark: string;
}

interface MouldRowData {
  kind: 'mould';
  key: string; // stable: e.g. "initial" or "mould-JOBID-at-09:00"
  jobId: string;
  jobName: string;
  checks: Record<string, string>;
  changedKeys?: Record<string, boolean>; // highlight only cells that changed at this mould-change row
  eff: string;
  weightF: string;
  weightR: string;
  remark: string;
}

interface HourRowData {
  kind: 'hour';
  key: string; // stable: "hour-07:00"
  time: string;
  jobId: string;
  jobName: string;
  values: RowValues;
}

type ShiftRow = MouldRowData | HourRowData;

interface ShiftValues {
  rows: ShiftRow[];
}

interface MachineFormData {
  date: string;
  shifts: ShiftValues[];
}

interface HourJobInfo {
  time: string;
  jobId: string;
  jobName: string;
}

interface HourlyHotEndRow {
  section: number;
  cavity: string; // F / M / R
  mould: string;
  mouldTouched?: boolean; // true when user manually edited/cleared this cell; prevents auto carry-forward overwrite
  mouldCleared?: boolean; // true when job-end split cleared this cell; blocks carry-forward until re-entered
  weight: string;
  defects: string[];
  remark: string;
}

interface HourlyJobChangeover {
  endJobTime: string;       // "HH:mm" 24h
  newJobBottle: string;     // bottle/product name
  mouldSetNo: string;       // local mould set number
  newJobStartTime: string;  // "HH:mm" 24h
  activeJobId: string;      // V<machineNo>-<DDMMYYYY>
}

interface HourlyShiftStaff {
  productionShiftIncharge: string;
  qaExecutive: string;
  hotEndChecker: string;
  machineOperator: string;
}

interface HourlyHotEndMachineData {
  date: string;
  // keyed by date -> hourSlot -> rows (source of truth)
  byDateHour: Record<string, Record<string, HourlyHotEndRow[]>>;
  // keyed by dateKey (yyyy-mm-dd or __no_date__) for job changeover tracking (local/session only)
  changeoverByDate: Record<string, HourlyJobChangeover>;
  // keyed by dateKey -> shift (1 | 2 | 3) for local/session shift staff assignments
  staffByDateShift?: Record<string, Partial<Record<1 | 2 | 3, HourlyShiftStaff>>>;
}

const HOURLY_TIME_SLOTS = [
  '7 AM','8 AM','9 AM','10 AM','11 AM','12 PM','1 PM','2 PM','3 PM','4 PM','5 PM','6 PM',
  '7 PM','8 PM','9 PM','10 PM','11 PM','12 AM','1 AM','2 AM','3 AM','4 AM','5 AM','6 AM',
] as const;
type HourSlot = typeof HOURLY_TIME_SLOTS[number];

const HOUR_SLOT_TO_24H: Record<string, string> = {
  '7 AM': '07:00', '8 AM': '08:00', '9 AM': '09:00', '10 AM': '10:00', '11 AM': '11:00', '12 PM': '12:00',
  '1 PM': '13:00', '2 PM': '14:00', '3 PM': '15:00', '4 PM': '16:00', '5 PM': '17:00', '6 PM': '18:00',
  '7 PM': '19:00', '8 PM': '20:00', '9 PM': '21:00', '10 PM': '22:00', '11 PM': '23:00', '12 AM': '00:00',
  '1 AM': '01:00', '2 AM': '02:00', '3 AM': '03:00', '4 AM': '04:00', '5 AM': '05:00', '6 AM': '06:00',
};
const HOUR_24H_TO_SLOT: Record<string, HourSlot> = Object.fromEntries(
  Object.entries(HOUR_SLOT_TO_24H).map(([slot, hh]) => [hh, slot as HourSlot])
) as Record<string, HourSlot>;

const slotToRegisterHour = (slot: string): string | null => HOUR_SLOT_TO_24H[slot] ?? null;
const registerHourToSlot = (hhmm: string): HourSlot | null => HOUR_24H_TO_SLOT[hhmm] ?? null;

const slotTo24Hour = (slot: string): string | null => HOUR_SLOT_TO_24H[slot] ?? null;
const SLOT_INDEX: Record<string, number> = Object.fromEntries(HOURLY_TIME_SLOTS.map((s, i) => [s, i])) as Record<string, number>;

const pad2 = (n: number) => String(n).padStart(2, '0');
const dateToKey = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const addDaysKey = (dateKey: string, days: number): string => {
  const [y, m, d] = dateKey.split('-').map((v) => parseInt(v, 10));
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + days);
  return dateToKey(dt);
};
const cmpDateKey = (a: string, b: string) => a.localeCompare(b);

type HourlyMouldSource = 'manual' | 'carry' | 'none';

const slotCycleMinutes = (slot: string): number => {
  const base = HOUR_SLOT_TO_24H[slot];
  if (base) {
    const [hh, mm] = base.split(':').map((v) => parseInt(v, 10));
    return (((hh * 60 + mm) - 420) + 1440) % 1440; // 7:00 AM = 0
  }
  const m = String(slot || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (m) {
    let hh = parseInt(m[1], 10) % 12;
    if (m[3].toUpperCase() === 'PM') hh += 12;
    const mmn = parseInt(m[2], 10);
    return (((hh * 60 + mmn) - 420) + 1440) % 1440;
  }
  return Number.MAX_SAFE_INTEGER;
};

const sortSlotsByCycle = (slots: string[]): string[] =>
  [...slots].sort((a, b) => {
    const da = slotCycleMinutes(a); const db = slotCycleMinutes(b);
    if (da !== db) return da - db;
    return a.localeCompare(b);
  });

const parseHhmm24 = (hhmm: string): { hh: number; mm: number } | null => {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
};

const format12Hour = (hh24: number): number => {
  const h = hh24 % 12;
  return h === 0 ? 12 : h;
};
const meridiemFor = (hh24: number): 'AM' | 'PM' => (hh24 >= 12 ? 'PM' : 'AM');

const hhmmToCycleMinute = (hhmm: string): number | null => {
  const p = parseHhmm24(hhmm);
  if (!p) return null;
  return (((p.hh * 60 + p.mm) - 420) + 1440) % 1440;
};

const cycleMinuteToBaseSlot = (mins: number): HourSlot | null => {
  const absolute = (mins + 420) % 1440;
  const hh = Math.floor(absolute / 60);
  return HOUR_24H_TO_SLOT[`${pad2(hh)}:00`] ?? null;
};

const hhmmToDisplayLabel = (hhmm: string): string | null => {
  const p = parseHhmm24(hhmm);
  if (!p) return null;
  return `${format12Hour(p.hh)}:${pad2(p.mm)} ${meridiemFor(p.hh)}`;
};

const hhmmWithoutMeridiem = (hhmm: string): string | null => {
  const p = parseHhmm24(hhmm);
  if (!p) return null;
  return `${format12Hour(p.hh)}:${pad2(p.mm)}`;
};

const hourRangeLabel = (slot: string): string => {
  const start24 = HOUR_SLOT_TO_24H[slot];
  if (!start24) return slot;
  const idx = SLOT_INDEX[slot] ?? 0;
  const nextSlot = HOURLY_TIME_SLOTS[(idx + 1) % HOURLY_TIME_SLOTS.length];
  const end24 = HOUR_SLOT_TO_24H[nextSlot];
  const endHh = parseInt(end24.slice(0, 2), 10);
  return `${format12Hour(parseInt(start24.slice(0, 2), 10))}-${format12Hour(endHh)} ${meridiemFor(endHh)}`;
};

const RANGE_LABEL_TO_SLOT: Record<string, HourSlot> = Object.fromEntries(
  HOURLY_TIME_SLOTS.map((s) => [hourRangeLabel(s), s]),
) as Record<string, HourSlot>;

const resolveSlotKeyFromParam = (
  rawHour: string | null | undefined,
  co?: HourlyJobChangeover,
): string | null => {
  const cleaned = String(rawHour ?? '').trim();
  if (!cleaned) return null;
  if ((HOURLY_TIME_SLOTS as readonly string[]).includes(cleaned)) return cleaned;
  if (RANGE_LABEL_TO_SLOT[cleaned]) return RANGE_LABEL_TO_SLOT[cleaned];
  if (co) {
    const split = getSplitSlotInfos(co).find((s) => s.key === cleaned || s.label === cleaned);
    if (split) return split.key;
  }
  const mSplit = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?-.*?(AM|PM)$/i);
  if (mSplit) {
    const hh = parseInt(mSplit[1], 10);
    const mer = (mSplit[3] || mSplit[4]).toUpperCase();
    const candidate = `${hh} ${mer}`;
    if ((HOURLY_TIME_SLOTS as readonly string[]).includes(candidate)) return candidate;
  }
  return null;
};

interface HourlySplitSlotInfo {
  key: string;
  label: string;
  baseSlot: string;
  cycleMin: number;
  kind: 'end' | 'start';
}

const getSplitSlotInfos = (co: HourlyJobChangeover | undefined): HourlySplitSlotInfo[] => {
  if (!co) return [];
  const out: HourlySplitSlotInfo[] = [];

  const endMin = hhmmToCycleMinute(co.endJobTime);
  const endKey = hhmmToDisplayLabel(co.endJobTime);
  const startKeyForDedupe = hhmmToDisplayLabel(co.newJobStartTime);
  const endBase = endMin === null ? null : cycleMinuteToBaseSlot(endMin);
  if (endMin !== null && endKey && endBase && endKey !== startKeyForDedupe) {
    const baseHh = parseInt(HOUR_SLOT_TO_24H[endBase].slice(0, 2), 10);
    out.push({ key: endKey, label: `${format12Hour(baseHh)}-${endKey}`, baseSlot: endBase, cycleMin: endMin, kind: 'end' });
  }

  const startMin = hhmmToCycleMinute(co.newJobStartTime);
  const startKey = hhmmToDisplayLabel(co.newJobStartTime);
  const startNoMeridiem = hhmmWithoutMeridiem(co.newJobStartTime);
  const startBase = startMin === null ? null : cycleMinuteToBaseSlot(startMin);
  if (startMin !== null && startKey && startNoMeridiem && startBase) {
    const nextSlot = HOURLY_TIME_SLOTS[(SLOT_INDEX[startBase] + 1) % HOURLY_TIME_SLOTS.length];
    const nextHh = parseInt(HOUR_SLOT_TO_24H[nextSlot].slice(0, 2), 10);
    const parsed = parseHhmm24(co.newJobStartTime);
    const label = parsed && meridiemFor(parsed.hh) === meridiemFor(nextHh)
      ? `${startNoMeridiem}-${nextSlot}`
      : `${startKey}-${nextSlot}`;
    out.push({ key: startKey, label, baseSlot: startBase, cycleMin: startMin, kind: 'start' });
  }

  return out;
};

type HourlyTimelineItem =
  | {
      kind: 'slot';
      key: string;
      label: string;
      isSplit: boolean;
      splitKind?: 'end' | 'start';
      cycleMin: number;
    }
  | {
      kind: 'gap';
      key: string;
      label: string;
      durationLabel: string;
      cycleMin: number;
    };

const getChangeoverGapInfo = (
  co: HourlyJobChangeover | undefined,
): { durationMinutes: number; durationLabel: string; endCycleMin: number; startCycleMin: number } | null => {
  if (!co) return null;
  const endMin = hhmmToCycleMinute(co.endJobTime);
  const startMin = hhmmToCycleMinute(co.newJobStartTime);
  if (endMin === null || startMin === null) return null;
  const diff = startMin - endMin;
  if (diff <= 0) return null;
  return {
    durationMinutes: diff,
    durationLabel: `${diff} Min${diff === 1 ? '' : 's'}`,
    endCycleMin: endMin,
    startCycleMin: startMin,
  };
};

const getMissingChangeoverFields = (co: HourlyJobChangeover | undefined): string[] => {
  const c = co ?? { endJobTime: '', newJobBottle: '', mouldSetNo: '', newJobStartTime: '', activeJobId: '' };
  const missing: string[] = [];
  if (!String(c.endJobTime || '').trim()) missing.push('End Job');
  if (!String(c.newJobBottle || '').trim()) missing.push('New Job');
  if (!String(c.mouldSetNo || '').trim()) missing.push('Mould Set no.');
  if (!String(c.newJobStartTime || '').trim()) missing.push('Start Time');
  return missing;
};

const buildHourlyTimelineItems = (co: HourlyJobChangeover | undefined): HourlyTimelineItem[] => {
  const splits = getSplitSlotInfos(co);
  const gap = getChangeoverGapInfo(co);
  const items: HourlyTimelineItem[] = [];
  for (const base of HOURLY_TIME_SLOTS as unknown as string[]) {
    const inSlot = splits
      .filter((s) => s.baseSlot === base)
      .sort((a, b) => a.cycleMin - b.cycleMin || a.kind.localeCompare(b.kind));
    if (inSlot.length > 0) {
      // Replace the overlapped full hour slot with its split sub-slots
      for (const split of inSlot) {
        items.push({
          kind: 'slot',
          key: split.key,
          label: split.label,
          isSplit: true,
          splitKind: split.kind,
          cycleMin: split.cycleMin,
        });
        if (split.kind === 'end' && gap) {
          items.push({
            kind: 'gap',
            key: 'changeover-gap',
            label: 'Job Change',
            durationLabel: gap.durationLabel,
            cycleMin: split.cycleMin + 0.5,
          });
        }
      }
    } else {
      items.push({
        kind: 'slot',
        key: base,
        label: hourRangeLabel(base),
        isSplit: false,
        cycleMin: slotCycleMinutes(base),
      });
    }
  }
  return items;
};

const getEffectiveMouldForCell = (
  byDateHour: Record<string, Record<string, HourlyHotEndRow[]>> | undefined,
  dateKey: string,
  hourSlot: string,
  section: number,
  cavity: string,
): { value: string; source: HourlyMouldSource; fromDate?: string; fromHour?: string } => {
  if (!byDateHour) return { value: '', source: 'none' };

  const readCell = (dKey: string, slot: string) => {
    const rows = byDateHour[dKey]?.[slot];
    if (!rows) return undefined;
    return rows.find((r) => r.section === section && r.cavity === cavity);
  };

  const daySlots = (dKey: string): string[] => {
    const keys = Object.keys(byDateHour[dKey] ?? {});
    const set = new Set<string>([...HOURLY_TIME_SLOTS as unknown as string[], ...keys]);
    return sortSlotsByCycle(Array.from(set));
  };

  // same day, earlier-or-equal hours (nearest first), including split-time slots
  const sameDaySlots = daySlots(dateKey);
  const currentMin = slotCycleMinutes(hourSlot);
  for (let i = sameDaySlots.length - 1; i >= 0; i--) {
    const slot = sameDaySlots[i];
    if (slotCycleMinutes(slot) > currentMin) continue;
    const cell = readCell(dateKey, slot);
    if (cell?.mouldCleared) {
      return { value: '', source: 'none', fromDate: dateKey, fromHour: slot };
    }
    if (cell && cell.mouldTouched) {
      return { value: cell.mould ?? '', source: 'manual', fromDate: dateKey, fromHour: slot };
    }
  }
  // previous days: scan existing dates strictly prior to dateKey from newest to oldest, latest hour to earliest
  if (dateKey !== '__no_date__') {
    const prevDateKeys = Object.keys(byDateHour)
      .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k) && cmpDateKey(k, dateKey) < 0)
      .sort((a, b) => cmpDateKey(b, a));
    for (const dKey of prevDateKeys) {
      const slots = daySlots(dKey);
      for (let i = slots.length - 1; i >= 0; i--) {
        const slot = slots[i];
        const cell = readCell(dKey, slot);
        if (cell?.mouldCleared) {
          return { value: '', source: 'none', fromDate: dKey, fromHour: slot };
        }
        if (cell && cell.mouldTouched) {
          return { value: cell.mould ?? '', source: 'carry', fromDate: dKey, fromHour: slot };
        }
      }
    }
  }
  return { value: '', source: 'none' };
};

const TOP_TABS: { id: TopTab; label: string; icon: React.ReactNode }[] = [
  { id: 'machine-view', label: 'Machine View', icon: <LayoutDashboard className="h-4 w-4" aria-hidden="true" /> },
  { id: 'hourly-hot-end', label: 'Hourly Hotend Inspection Report', icon: <Clock className="h-4 w-4" aria-hidden="true" /> },
  { id: 'hot-end', label: 'Hot End Inspection Register', icon: <ClipboardList className="h-4 w-4" aria-hidden="true" /> },
  { id: 'cold-end', label: 'Cold End Inspection', icon: <Snowflake className="h-4 w-4" aria-hidden="true" /> },
];

const MACHINES: MachineId[] = [1, 2, 3, 4];
const SHIFT_LABELS = ['Shift 1', 'Shift 2', 'Shift 3'] as const;
const SHIFT_HOUR_LABELS: string[][] = [
  ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00'],
  ['15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00'],
  ['23:00', '00:00', '01:00', '02:00', '03:00', '04:00', '05:00', '06:00'],
];

const getTodayLocalDate = (): string => {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const getLiveHourSlot = (): HourSlot => {
  const h = new Date().getHours(); // 0-23 local
  const map: Record<number, HourSlot> = {
    0: '12 AM', 1: '1 AM', 2: '2 AM', 3: '3 AM', 4: '4 AM', 5: '5 AM', 6: '6 AM',
    7: '7 AM', 8: '8 AM', 9: '9 AM', 10: '10 AM', 11: '11 AM', 12: '12 PM',
    13: '1 PM', 14: '2 PM', 15: '3 PM', 16: '4 PM', 17: '5 PM', 18: '6 PM',
    19: '7 PM', 20: '8 PM', 21: '9 PM', 22: '10 PM', 23: '11 PM',
  };
  return map[h] ?? '7 AM';
};

const SECTIONS_A = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const SECTIONS_B = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const SUBCOLS_A = ['F', 'M', 'R'] as const;
const SUBCOLS_B = ['F', 'R'] as const;

/* Hourly Production Report theme tokens */
const C = {
  border: '#e2e8f0',
  borderStrong: '#94a3b8',
  headerBg: '#f8fafc',
  headerText: '#1e293b',
  textMain: '#1e293b',
  textMuted: '#64748b',
  white: '#ffffff',
};
const SHIFT_ROW_BG = ['#f4f8ff', '#f3fdf6', '#fffdf2'];

const getLayout = (machine: MachineId): { sections: number[]; subCols: string[]; layoutName: string } => {
  if (machine === 1 || machine === 4) {
    return { sections: [...SECTIONS_A], subCols: [...SUBCOLS_A], layoutName: 'Layout A' };
  }
  return { sections: [...SECTIONS_B], subCols: [...SUBCOLS_B], layoutName: 'Layout B' };
};

const makeHourlyRows = (machine: MachineId): HourlyHotEndRow[] => {
  const { sections, subCols } = getLayout(machine);
  const rows: HourlyHotEndRow[] = [];
  for (const section of sections) {
    for (const cavity of subCols) {
      rows.push({ section, cavity, mould: '', weight: '', defects: [], remark: '' });
    }
  }
  return rows;
};

const makeHourRowsMap = (machine: MachineId): Record<string, HourlyHotEndRow[]> => {
  const rowsByHour: Record<string, HourlyHotEndRow[]> = {};
  for (const h of HOURLY_TIME_SLOTS) rowsByHour[h] = makeHourlyRows(machine);
  return rowsByHour;
};

const makeEmptyHourlyMachineData = (machine: MachineId): HourlyHotEndMachineData => ({
  date: getTodayLocalDate(),
  byDateHour: {},
  changeoverByDate: {},
  staffByDateShift: {},
});

const getHourlyRowsFor = (machineData: HourlyHotEndMachineData, machine: MachineId, date: string, hour: string): HourlyHotEndRow[] => {
  const d = machineData.byDateHour[date];
  const rows = d?.[hour];
  return rows ?? makeHourlyRows(machine);
};

const makeInitialHourlyData = (): Record<MachineId, HourlyHotEndMachineData> => ({
  1: makeEmptyHourlyMachineData(1),
  2: makeEmptyHourlyMachineData(2),
  3: makeEmptyHourlyMachineData(3),
  4: makeEmptyHourlyMachineData(4),
});

const makeEmptyRowValues = (): RowValues => ({
  checks: {},
  eff: '',
  weightF: '',
  weightR: '',
  remark: '',
});

const makeMouldRow = (key: string, jobId = '', jobName = ''): MouldRowData => ({
  kind: 'mould',
  key,
  jobId,
  jobName,
  checks: {},
  eff: '',
  weightF: '',
  weightR: '',
  remark: '',
});

const makeHourRow = (time: string, jobId = '', jobName = ''): HourRowData => ({
  kind: 'hour',
  key: `hour-${time}`,
  time,
  jobId,
  jobName,
  values: makeEmptyRowValues(),
});

const makeDefaultShift = (shiftIndex: number): ShiftValues => {
  const times = SHIFT_HOUR_LABELS[shiftIndex] ?? [];
  const rows: ShiftRow[] = [makeMouldRow(`mould-initial-${shiftIndex}`)];
  for (const t of times) rows.push(makeHourRow(t));
  return { rows };
};

const makeEmptyMachineData = (): MachineFormData => ({
  date: getTodayLocalDate(),
  shifts: [0, 1, 2].map((i) => makeDefaultShift(i)),
});

const makeInitialData = (): Record<MachineId, MachineFormData> => ({
  1: makeEmptyMachineData(),
  2: makeEmptyMachineData(),
  3: makeEmptyMachineData(),
  4: makeEmptyMachineData(),
});

const cellKey = (section: number, sub: string) => `${section}-${sub}`;

const inputBase: React.CSSProperties = {
  width: '100%',
  height: '100%',
  minHeight: '30px',
  padding: '2px 4px',
  fontSize: '12px',
  fontWeight: 700,
  color: C.textMain,
  backgroundColor: 'transparent',
  border: '1px solid transparent',
  borderRadius: 0,
  outline: 'none',
  boxSizing: 'border-box',
};
const numericStyle: React.CSSProperties = { ...inputBase, textAlign: 'center', fontVariantNumeric: 'tabular-nums' };
const textStyle: React.CSSProperties = { ...inputBase, textAlign: 'left' };

const focusInput = (el: HTMLInputElement | null) => {
  if (!el) return;
  el.style.borderColor = '#2563eb';
  el.style.boxShadow = 'inset 0 0 0 1px #2563eb';
  el.style.backgroundColor = '#eff6ff';
  el.style.color = '#1e293b';
};

type DefectStyle = { bg: string; color: string; border: string };
type DefectMeta = DefectStyle & { group?: string };

const CUSTOM_DEFECT_STYLE: DefectStyle = { bg: '#fee2e2', color: '#b91c1c', border: '#ef4444' };

const resolveDefectMeta = (value: string, defectGroups: DefectGroup[]): DefectMeta | null => {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  for (const g of defectGroups) {
    if (g.items.some((it) => it.trim().toLowerCase() === v)) {
      const s = styleForDefectCategory(g.group);
      return { bg: s.bg, color: s.color, border: s.border, group: g.group };
    }
  }
  return null;
};

const resolveDefectStyle = (value: string, defectGroups: DefectGroup[]): DefectStyle | null =>
  resolveDefectMeta(value, defectGroups);

// Map 24h "07:00" labels to API time keys like "7:00 AM" used by quality hourly grid
const toApiTimeKey = (hhmm: string): string => {
  const [hhStr, mm] = hhmm.split(':');
  const hh = Number(hhStr);
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${mm} ${suffix}`;
};

const normalizeJobId = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  return String(v).trim();
};

// Build shift rows by merging existing rows (preserve entered mould/values) with hourly job info.
// Also inserts/syncs mould rows from effective mould maps (Hourly Hotend source of truth) and
// marks changedKeys for mid-shift (and shift-boundary) mould changes (for yellow highlight).
const buildShiftRows = (
  shiftIndex: number,
  existingRows: ShiftRow[] | undefined,
  jobsByTime: Record<string, HourJobInfo>,
  mouldByTime?: Record<string, Record<string, string>>,
  sections: number[] = [],
  subCols: string[] = [],
  prevShiftLastMap?: Record<string, string>,
): ShiftRow[] => {
  const times = SHIFT_HOUR_LABELS[shiftIndex] ?? [];
  const existingByKey = new Map<string, ShiftRow>();
  for (const r of existingRows ?? []) existingByKey.set(r.key, r);

  const mapsEqual = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) => {
    if (!a || !b) return false;
    for (const sec of sections) for (const sub of subCols) { const k = cellKey(sec, sub); if ((a[k] ?? '') !== (b[k] ?? '')) return false; }
    return true;
  };
  const diffKeys = (prevMap: Record<string, string> | undefined, nextMap: Record<string, string>) => {
    const out: Record<string, boolean> = {};
    for (const sec of sections) for (const sub of subCols) { const k = cellKey(sec, sub); if ((prevMap?.[k] ?? '') !== (nextMap[k] ?? '')) out[k] = true; }
    return out;
  };
  const hasAnyValue = (map: Record<string, string> | undefined) => {
    if (!map) return false;
    for (const sec of sections) for (const sub of subCols) { if ((map[cellKey(sec, sub)] ?? '').trim() !== '') return true; }
    return false;
  };

  const rows: ShiftRow[] = [];
  // initial mould row (always first)
  const initialKey = `mould-initial-${shiftIndex}`;
  const existingInitial = existingByKey.get(initialKey);
  const firstHour = times[0] ?? '07:00';
  const initialMap = mouldByTime?.[firstHour];
  const baseInitial = existingInitial && existingInitial.kind === 'mould' ? { ...existingInitial } : makeMouldRow(initialKey);
  const initialChangedKeys =
    initialMap && hasAnyValue(prevShiftLastMap) ? diffKeys(prevShiftLastMap, initialMap) : {};
  rows.push(
    initialMap
      ? { ...baseInitial, checks: { ...baseInitial.checks, ...initialMap }, changedKeys: initialChangedKeys }
      : { ...baseInitial, changedKeys: {} },
  );

  let prevJobId = '';
  let hasPrev = false;
  let prevMouldMap: Record<string, string> | undefined = initialMap ? { ...initialMap } : undefined;
  for (const t of times) {
    const info = jobsByTime[t];
    const jobId = info?.jobId ?? '';
    const jobName = info?.jobName ?? '';
    const currentMap = mouldByTime?.[t];

    const jobChanged = hasPrev && jobId !== prevJobId;
    const changedDiff = currentMap && prevMouldMap ? diffKeys(prevMouldMap, currentMap) : {};
    const mouldChanged = !!(currentMap && prevMouldMap && !mapsEqual(prevMouldMap, currentMap) && Object.values(changedDiff).some(Boolean));

    // Mid-shift change: insert mould row directly above this hour when job OR mould values change
    if (mouldChanged || jobChanged) {
      const mouldKey = `mould-change-${shiftIndex}-${t}`;
      const existingMould = existingByKey.get(mouldKey) ?? (jobChanged ? existingByKey.get(`mould-${shiftIndex}-${t}-${jobId || 'none'}`) : undefined);
      const base = existingMould && existingMould.kind === 'mould'
        ? { ...existingMould, jobId, jobName }
        : makeMouldRow(mouldKey, jobId, jobName);
      rows.push(
        currentMap
          ? { ...base, checks: { ...base.checks, ...currentMap }, changedKeys: mouldChanged ? changedDiff : {} }
          : { ...base, changedKeys: {} },
      );
    }

    const hourKey = `hour-${t}`;
    const existingHour = existingByKey.get(hourKey);
    if (existingHour && existingHour.kind === 'hour') {
      rows.push({ ...existingHour, time: t, jobId, jobName });
    } else {
      rows.push(makeHourRow(t, jobId, jobName));
    }

    prevJobId = jobId;
    hasPrev = true;
    if (currentMap) prevMouldMap = { ...currentMap };
  }
  return rows;
};

const getShiftHourJobs = (shiftIndex: number, machineHourly: Record<string, any> | undefined): Record<string, HourJobInfo> => {
  const map: Record<string, HourJobInfo> = {};
  const times = SHIFT_HOUR_LABELS[shiftIndex] ?? [];
  for (const t of times) {
    const apiKey = toApiTimeKey(t);
    const entry = machineHourly?.[apiKey];
    const jobId = normalizeJobId(entry?.job_id);
    // job name is not stored in hourly entry; we show jobId as fallback label if no name known.
    map[t] = { time: t, jobId, jobName: '' };
  }
  return map;
};
﻿/** Searchable defect dropdown that opens on click/focus (no arrow icon). Tooltip shows only on direct pointer hover over this exact cell. */
const DefectDropdown: React.FC<{
  value: string;
  onChange: (v: string) => void;
  defectGroups: DefectGroup[];
  isLoading: boolean;
  align?: 'left' | 'center';
  placeholder?: string;
  cellId: string;
  hoveredCellId: string | null;
  onCellHover: (id: string | null) => void;
}> = ({ value, onChange, defectGroups, isLoading, align = 'center', placeholder = '', cellId, hoveredCellId, onCellHover }) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxH: number; openUp: boolean }>({
    top: 0, left: 0, width: 260, maxH: 280, openUp: false,
  });

  const selectedStyle = useMemo(() => resolveDefectStyle(value, defectGroups), [value, defectGroups]);
  const isHovered = hoveredCellId === cellId;

  const updatePos = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const openUp = spaceBelow < 260 && spaceAbove > spaceBelow;
    const width = Math.max(280, r.width + 100);
    let left = align === 'left' ? r.left : r.left + r.width / 2 - width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    const maxH = Math.min(300, Math.max(160, (openUp ? spaceAbove : spaceBelow) - 12));
    setPos({ top: openUp ? r.top - 4 : r.bottom + 4, left, width, maxH, openUp });
  }, [align]);

  useEffect(() => {
    if (!open) { setSearch(''); return; }
    updatePos();
    const onScroll = (e: Event) => {
      if (popRef.current && popRef.current.contains(e.target as Node)) return;
      updatePos();
    };
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); inputRef.current?.blur(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  // Clear tooltip on scroll anywhere
  useEffect(() => {
    if (!isHovered) return;
    const clear = () => onCellHover(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [isHovered, onCellHover]);

  const q = search.toLowerCase().trim();
  const filtered = defectGroups
    .map((g) => ({ ...g, items: g.items.filter((d) => d.toLowerCase().includes(q)) }))
    .filter((g) => g.items.length > 0);

  const select = (name: string) => {
    onChange(name);
    setOpen(false);
    setSearch('');
  };

  const valueStyle: React.CSSProperties = selectedStyle
    ? { backgroundColor: selectedStyle.bg, color: selectedStyle.color, boxShadow: `inset 0 0 0 1px ${selectedStyle.border}` }
    : {};

  useLayoutEffect(() => {
    if (!isHovered || !value.trim() || !anchorRef.current) {
      setTooltipPos(null);
      return;
    }
    const r = anchorRef.current.getBoundingClientRect();
    const width = Math.min(360, Math.max(160, r.width + 80));
    let left = align === 'left' ? r.left : r.left + r.width / 2 - width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    setTooltipPos({ top: r.top - 8, left, width });
  }, [isHovered, value, align]);

  return (
    <div
      ref={anchorRef}
      style={{ position: 'relative', width: '100%', height: '100%' }}
      onMouseEnter={() => onCellHover(cellId)}
      onMouseLeave={() => { if (hoveredCellId === cellId) onCellHover(null); }}
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        title={value || ''}
        placeholder={placeholder}
        onFocus={(e) => { focusInput(e.currentTarget); setOpen(true); }}
        onClick={() => setOpen(true)}
        onChange={(e) => { onChange(e.target.value); if (!open) setOpen(true); }}
        onBlur={(e) => {
          const el = e.currentTarget;
          el.style.borderColor = 'transparent';
          if (selectedStyle) {
            el.style.backgroundColor = selectedStyle.bg;
            el.style.color = selectedStyle.color;
            el.style.boxShadow = `inset 0 0 0 1px ${selectedStyle.border}`;
          } else {
            el.style.backgroundColor = 'transparent';
            el.style.color = '';
            el.style.boxShadow = 'none';
          }
        }}
        style={{ ...(align === 'left' ? textStyle : { ...textStyle, textAlign: 'center' }), ...valueStyle }}
      />
      {isHovered && value.trim() !== '' && tooltipPos && createPortal(
        <div
          style={{
            position: 'fixed',
            left: tooltipPos.left,
            top: tooltipPos.top,
            transform: 'translateY(-100%)',
            zIndex: 100000,
            width: tooltipPos.width,
            padding: '8px 10px',
            fontSize: '12px',
            fontWeight: 700,
            lineHeight: 1.4,
            color: selectedStyle?.color ?? C.textMain,
            backgroundColor: selectedStyle?.bg ?? '#ffffff',
            border: `1px solid ${selectedStyle?.border ?? '#cbd5e1'}`,
            borderRadius: 6,
            boxShadow: '0 8px 20px rgba(15,23,42,0.2)',
            whiteSpace: 'normal',
            wordBreak: 'break-word',
            pointerEvents: 'none',
          }}
          role="tooltip"
        >
          <div style={{ fontSize: '9px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', opacity: 0.75, marginBottom: 2 }}>Defect</div>
          <div>{value}</div>
        </div>,
        document.body
      )}
      {open && createPortal(
        <div
          ref={popRef}
          style={{
            position: 'fixed',
            top: pos.openUp ? undefined : pos.top,
            bottom: pos.openUp ? (window.innerHeight - pos.top) : undefined,
            left: pos.left,
            width: pos.width,
            maxHeight: pos.maxH,
            zIndex: 99999,
            backgroundColor: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: 6,
            boxShadow: '0 10px 28px rgba(15,23,42,0.18)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div style={{ padding: '6px 8px', borderBottom: '1px solid #f1f5f9', flexShrink: 0 }}>
            <input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search defects..."
              style={{
                width: '100%', padding: '6px 8px', fontSize: '12px', fontWeight: 600,
                border: '1px solid #e2e8f0', borderRadius: 4, outline: 'none', color: C.textMain, boxSizing: 'border-box',
              }}
            />
          </div>
          <div style={{ overflowY: 'auto', flex: 1 }}>
            {isLoading && <div style={{ padding: '12px', fontSize: '12px', color: C.textMuted, textAlign: 'center' }}>Loading defects...</div>}
            {!isLoading && filtered.length === 0 && (
              <div style={{ padding: '12px', fontSize: '12px', color: C.textMuted, textAlign: 'center' }}>No defects found</div>
            )}
            {filtered.map((g) => {
              const s = styleForDefectCategory(g.group);
              return (
                <div key={g.group}>
                  <div style={{
                    padding: '5px 10px', fontSize: '10px', fontWeight: 800, letterSpacing: '0.06em',
                    textTransform: 'uppercase', color: s.color, backgroundColor: s.bg, borderTop: `1px solid ${s.border}`,
                    position: 'sticky', top: 0, zIndex: 1,
                  }}>
                    {g.group}
                  </div>
                  {g.items.map((item) => {
                    const active = value.trim().toLowerCase() === item.toLowerCase();
                    return (
                      <div
                        key={item}
                        title={item}
                        onMouseDown={(e) => { e.preventDefault(); select(item); }}
                        style={{
                          padding: '7px 12px', fontSize: '12px', fontWeight: 700, color: C.textMain,
                          cursor: 'pointer', backgroundColor: active ? '#eff6ff' : 'transparent',
                          whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: 1.3,
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = active ? '#eff6ff' : 'transparent'; }}
                      >
                        {item}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {value && (
            <div style={{ padding: '6px 10px', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <span style={{ fontSize: '11px', color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }} title={value}>
                Selected: <b style={{ color: selectedStyle?.color ?? C.textMain }}>{value}</b>
              </span>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); onChange(''); setSearch(''); }}
                style={{ fontSize: '11px', color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700, flexShrink: 0 }}
              >
                Clear
              </button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
};

const MultiDefectDropdown: React.FC<{
  values: string[];
  onChange: (v: string[]) => void;
  defectGroups: DefectGroup[];
  isLoading: boolean;
  placeholder?: string;
  cellId: string;
  hoveredCellId: string | null;
  onCellHover: (id: string | null) => void;
}> = ({ values, onChange, defectGroups, isLoading, placeholder = '', cellId, hoveredCellId, onCellHover }) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxH: number; openUp: boolean }>({
    top: 0, left: 0, width: 320, maxH: 300, openUp: false,
  });

  const isHovered = hoveredCellId === cellId;
  const selectedSet = useMemo(() => new Set(values.map((v) => v.trim().toLowerCase())), [values]);

  const updatePos = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
    const width = Math.max(320, Math.min(420, r.width + 40));
    let left = r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    const maxH = Math.min(320, Math.max(160, (openUp ? spaceAbove : spaceBelow) - 12));
    setPos({ top: openUp ? r.top - 4 : r.bottom + 4, left, width, maxH, openUp });
  }, []);

  useEffect(() => {
    if (!open) { setSearch(''); return; }
    updatePos();
    const onScroll = (e: Event) => {
      if (popRef.current && popRef.current.contains(e.target as Node)) return;
      updatePos();
    };
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); inputRef.current?.blur(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  useEffect(() => {
    if (!isHovered) return;
    const clear = () => onCellHover(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [isHovered, onCellHover]);

  const q = search.toLowerCase().trim();
  const filtered = defectGroups
    .map((g) => ({ ...g, items: g.items.filter((d) => d.toLowerCase().includes(q)) }))
    .filter((g) => g.items.length > 0);

  const toggle = (name: string) => {
    const key = name.trim().toLowerCase();
    if (!key) return;
    if (selectedSet.has(key)) {
      onChange(values.filter((v) => v.trim().toLowerCase() !== key));
    } else {
      onChange([...values, name.trim()]);
    }
  };

  const addCustomFromSearch = () => {
    const raw = search.trim();
    if (!raw) return;
    // prefer exact match from filtered/master list
    const exact = filtered.flatMap((g) => g.items).find((it) => it.toLowerCase() === raw.toLowerCase());
    const toAdd = exact ?? raw;
    const key = toAdd.toLowerCase();
    if (!selectedSet.has(key)) onChange([...values, toAdd]);
    setSearch('');
  };

  useLayoutEffect(() => {
    if (!isHovered || values.length === 0 || !anchorRef.current) {
      setTooltipPos(null);
      return;
    }
    const r = anchorRef.current.getBoundingClientRect();
    const width = Math.min(360, Math.max(180, r.width));
    let left = r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    setTooltipPos({ top: r.top - 8, left, width });
  }, [isHovered, values]);

  return (
    <div
      ref={anchorRef}
      style={{ position: 'relative', width: '100%', minHeight: '30px', height: '100%' }}
      onMouseEnter={() => onCellHover(cellId)}
      onMouseLeave={() => { if (hoveredCellId === cellId) onCellHover(null); }}
    >
      <div
        onMouseDown={(e) => {
          // keep focus flow stable and always open
          if ((e.target as HTMLElement)?.tagName?.toLowerCase() !== 'input') {
            e.preventDefault();
          }
          setOpen(true);
          requestAnimationFrame(() => inputRef.current?.focus());
        }}
        onClick={() => { setOpen(true); inputRef.current?.focus(); }}
        style={{
          minHeight: '32px',
          height: '100%',
          padding: '2px 6px',
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 4,
          cursor: 'text',
          backgroundColor: open ? '#eff6ff' : 'transparent',
          boxShadow: open ? 'inset 0 0 0 1px #2563eb' : 'none',
        }}
      >
        {values.map((v) => {
          const st = resolveDefectStyle(v, defectGroups);
          return (
            <span
              key={v}
              title={v}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                maxWidth: '100%',
                padding: '1px 6px',
                borderRadius: 4,
                fontSize: '10px',
                fontWeight: 700,
                lineHeight: 1.3,
                backgroundColor: st?.bg ?? '#f1f5f9',
                color: st?.color ?? C.textMain,
                border: `1px solid ${st?.border ?? '#cbd5e1'}`,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {v}
            </span>
          );
        })}
        <input
          ref={inputRef}
          type="text"
          value={open ? search : ''}
          placeholder={values.length === 0 ? (placeholder || 'Select / type defect') : ''}
          onFocus={() => { setOpen(true); }}
          onClick={() => setOpen(true)}
          onChange={(e) => { setSearch(e.target.value); if (!open) setOpen(true); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); addCustomFromSearch(); }
            if (e.key === 'Backspace' && !search && values.length > 0) {
              e.preventDefault();
              onChange(values.slice(0, -1));
            }
          }}
          onBlur={() => { /* close handled by outside click */ }}
          style={{
            flex: 1,
            minWidth: values.length === 0 ? '80px' : '40px',
            width: values.length === 0 ? '100%' : '40px',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            fontSize: '12px',
            fontWeight: 600,
            color: C.textMain,
            padding: '2px 0',
          }}
        />
      </div>
      {isHovered && values.length > 0 && !open && tooltipPos && createPortal(
        <div
          style={{
            position: 'fixed',
            left: tooltipPos.left,
            top: tooltipPos.top,
            transform: 'translateY(-100%)',
            zIndex: 100000,
            width: tooltipPos.width,
            padding: '8px 10px',
            fontSize: '11px',
            fontWeight: 700,
            lineHeight: 1.4,
            color: C.textMain,
            backgroundColor: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: 6,
            boxShadow: '0 8px 20px rgba(15,23,42,0.2)',
            whiteSpace: 'normal',
            wordBreak: 'break-word',
            pointerEvents: 'none',
          }}
          role="tooltip"
        >
          <div style={{ fontSize: '9px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', color: C.textMuted, marginBottom: 4 }}>Selected defects ({values.length})</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {values.map((v) => {
              const st = resolveDefectStyle(v, defectGroups);
              return <span key={v} style={{ padding: '1px 6px', borderRadius: 4, backgroundColor: st?.bg ?? '#f1f5f9', color: st?.color ?? C.textMain, border: `1px solid ${st?.border ?? '#cbd5e1'}` }}>{v}</span>;
            })}
          </div>
        </div>,
        document.body
      )}
      {open && createPortal(
        <div
          ref={popRef}
          style={{
            position: 'fixed',
            top: pos.openUp ? undefined : pos.top,
            bottom: pos.openUp ? (window.innerHeight - pos.top) : undefined,
            left: pos.left,
            width: pos.width,
            maxHeight: pos.maxH,
            zIndex: 99999,
            backgroundColor: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: 6,
            boxShadow: '0 10px 28px rgba(15,23,42,0.18)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div style={{ padding: '6px 8px', borderBottom: '1px solid #f1f5f9', flexShrink: 0 }}>
            <input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search defects..."
              style={{ width: '100%', padding: '6px 8px', fontSize: '12px', fontWeight: 600, border: '1px solid #e2e8f0', borderRadius: 4, outline: 'none', color: C.textMain, boxSizing: 'border-box' }}
            />
          </div>
          <div style={{ overflowY: 'auto', flex: 1 }}>
            {isLoading && <div style={{ padding: '12px', fontSize: '12px', color: C.textMuted, textAlign: 'center' }}>Loading defects...</div>}
            {!isLoading && filtered.length === 0 && <div style={{ padding: '12px', fontSize: '12px', color: C.textMuted, textAlign: 'center' }}>No defects found</div>}
            {filtered.map((g) => {
              const s = styleForDefectCategory(g.group);
              return (
                <div key={g.group}>
                  <div style={{ padding: '5px 10px', fontSize: '10px', fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', color: s.color, backgroundColor: s.bg, borderTop: `1px solid ${s.border}`, position: 'sticky', top: 0, zIndex: 1 }}>{g.group}</div>
                  {g.items.map((item) => {
                    const active = selectedSet.has(item.toLowerCase());
                    return (
                      <div
                        key={item}
                        title={item}
                        onMouseDown={(e) => { e.preventDefault(); toggle(item); }}
                        style={{ padding: '7px 12px', fontSize: '12px', fontWeight: 700, color: C.textMain, cursor: 'pointer', backgroundColor: active ? '#eff6ff' : 'transparent', display: 'flex', alignItems: 'flex-start', gap: 8, lineHeight: 1.3 }}
                        onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = active ? '#e0ecff' : '#f8fafc'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = active ? '#eff6ff' : 'transparent'; }}
                      >
                        <span style={{ width: 16, height: 16, marginTop: 1, borderRadius: 4, border: `1px solid ${active ? '#2563eb' : '#cbd5e1'}`, backgroundColor: active ? '#2563eb' : '#fff', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '10px', flexShrink: 0 }}>{active ? '✓' : ''}</span>
                        <span style={{ flex: 1, wordBreak: 'break-word' }}>{item}</span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          <div style={{ padding: '6px 10px', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <span style={{ fontSize: '11px', color: C.textMuted }}>Selected: <b style={{ color: C.textMain }}>{values.length}</b></span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {search.trim() && (
                <button type="button" onMouseDown={(e) => { e.preventDefault(); addCustomFromSearch(); }} style={{ fontSize: '11px', color: '#2563eb', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700, flexShrink: 0 }}>
                  Add "{search.trim()}"
                </button>
              )}
              <button type="button" onMouseDown={(e) => { e.preventDefault(); onChange([]); setSearch(''); }} style={{ fontSize: '11px', color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700, flexShrink: 0 }}>Clear</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};

interface HourlyHotEndTableProps {
  rows: HourlyHotEndRow[];
  machine: MachineId;
  dateKey: string;
  defectGroups: DefectGroup[];
  defectsLoading: boolean;
  onRowChange: (rowIndex: number, field: 'mould' | 'weight' | 'remark', value: string) => void;
  onRowDefectsChange: (rowIndex: number, defects: string[]) => void;
  onCellFocus?: (section: number, cavity: string, field: 'mould' | 'weight' | 'remark' | 'defects') => void;
  onCellBlur?: () => void;
  getEffectiveMould: (section: number, cavity: string) => { value: string; source: HourlyMouldSource; fromDate?: string; fromHour?: string };
}

const HourlyHotEndTable: React.FC<HourlyHotEndTableProps> = React.memo(({
  rows,
  machine,
  dateKey,
  defectGroups,
  defectsLoading,
  onRowChange,
  onRowDefectsChange,
  onCellFocus,
  onCellBlur,
  getEffectiveMould,
}) => {
  const { sections, subCols } = getLayout(machine);
  const [hoveredCellId, setHoveredCellId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mouldInputRefs = useRef<Array<HTMLInputElement | null>>([]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => setHoveredCellId(null);
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const BLUE = {
    border: '#bfdbfe',
    borderSoft: '#dbeafe',
    headerBg: '#eff6ff',
    headerBg2: '#dbeafe',
    headerText: '#1e3a8a',
    sectionDivider: '#64748b',
    sectionAccent: '#3b82f6',
    rowAlt: '#f8fbff',
  };

  const th: React.CSSProperties = {
    padding: '6px 6px',
    color: BLUE.headerText,
    fontWeight: 800,
    fontSize: '11px',
    borderBottom: `1px solid ${BLUE.border}`,
    borderRight: `1px solid ${BLUE.border}`,
    backgroundColor: BLUE.headerBg2,
    textAlign: 'center',
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
    boxShadow: 'inset 0 -1px 0 #bfdbfe',
  };
  const td: React.CSSProperties = {
    borderBottom: `1px solid ${BLUE.borderSoft}`,
    borderRight: `1px solid ${BLUE.borderSoft}`,
    padding: 0,
    verticalAlign: 'middle',
    height: '34px',
    fontSize: '12px',
    color: C.textMain,
    backgroundColor: C.white,
  };
  const sectionEndBorder = `2px solid ${BLUE.sectionDivider}`;

  // group rows by section in display order
  const rowsBySection = sections.map((sec) => ({
    section: sec,
    rows: rows.map((r, idx) => ({ r, idx })).filter(({ r }) => r.section === sec),
  }));

  return (
    <div className="flex flex-col w-full md:flex-1 md:min-h-0 md:overflow-hidden" style={{ backgroundColor: C.white, border: `1px solid ${BLUE.border}`, borderRadius: 10, boxShadow: '0 1px 2px rgba(37,99,235,0.06)' }}>
      {/* Mobile: continuous page-height table with horizontal scroll only. Desktop: bounded scroll container. */}
      <div
        ref={scrollRef}
        className="min-w-0 w-full overflow-x-auto md:flex-1 md:min-h-0 md:overflow-y-auto"
        style={{ WebkitOverflowScrolling: 'touch' } as React.CSSProperties}
        onScroll={() => setHoveredCellId(null)}
      >
        <table className="border-separate border-spacing-0 w-full min-w-[760px]" style={{ width: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '12px', tableLayout: 'fixed' }}>
          <thead>
            <tr>
              <th className="sticky left-0 top-auto z-30 md:left-auto md:top-0 md:z-20" style={{ ...th, width: 28, minWidth: 26, maxWidth: 28, textAlign: 'center', padding: '6px 2px' }}>Sec No</th>
              <th className="sticky left-7 top-auto z-30 md:left-auto md:top-0 md:z-20" style={{ ...th, width: 28, minWidth: 26, maxWidth: 28, textAlign: 'center', padding: '6px 2px' }}>Cavity</th>
              <th className="static md:sticky md:top-0 md:z-20" style={{ ...th, width: 80, minWidth: 72, maxWidth: 88, padding: '6px 4px' }}>Mould</th>
              <th className="static md:sticky md:top-0 md:z-20" style={{ ...th, width: 80, minWidth: 72, maxWidth: 88, padding: '6px 4px' }}>Weight</th>
              <th className="static md:sticky md:top-0 md:z-20" style={{ ...th, width: 420, minWidth: 340, maxWidth: 480, textAlign: 'left', paddingLeft: 8, paddingRight: 6 }}>Defects</th>
              <th className="static md:sticky md:top-0 md:z-20" style={{ ...th, width: 120, minWidth: 100, maxWidth: 160, textAlign: 'left', paddingLeft: 8, borderRight: 'none' }}>Remark</th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              let visualRowCounter = 0;
              const flatElements = rowsBySection.flatMap(({ section, rows: sectionRows }) => {
                return sectionRows.map(({ r, idx }, rowInSection) => {
                  const visualIdx = visualRowCounter++;
                  const isLastInSection = rowInSection === sectionRows.length - 1;
                  const bottomBorder = isLastInSection ? sectionEndBorder : `1px solid ${BLUE.borderSoft}`;
                  const cellIdBase = `hh-${machine}-${idx}`;
                  return (
                    <tr key={`${section}-${r.cavity}-${idx}`} style={{ backgroundColor: rowInSection % 2 === 0 ? C.white : BLUE.rowAlt }}>
                      {rowInSection === 0 && (
                        <td
                          rowSpan={sectionRows.length}
                          className="sticky left-0 z-10 md:static"
                          style={{
                            ...td,
                            textAlign: 'center',
                            fontWeight: 800,
                            fontSize: '13px',
                            color: BLUE.headerText,
                            backgroundColor: BLUE.headerBg,
                            borderBottom: sectionEndBorder,
                            borderRight: `1px solid ${BLUE.border}`,
                            width: 28,
                            minWidth: 26,
                            maxWidth: 28,
                            padding: '4px 2px',
                          }}
                        >
                          {section}
                        </td>
                      )}
                      <td
                        className="sticky left-7 z-10 md:static"
                        style={{
                          ...td,
                          textAlign: 'center',
                          fontWeight: 800,
                          color: '#1e40af',
                          backgroundColor: BLUE.headerBg,
                          borderBottom: bottomBorder,
                          borderRight: `1px solid ${BLUE.border}`,
                          width: 28,
                          minWidth: 26,
                          maxWidth: 28,
                          padding: '4px 2px',
                        }}
                      >
                        {r.cavity}
                      </td>
                      <td style={{ ...td, borderBottom: bottomBorder, borderRight: `1px solid ${BLUE.borderSoft}`, backgroundColor: 'inherit', width: 80, minWidth: 72, maxWidth: 88 }}>
                        {(() => {
                          const effectiveInfo = getEffectiveMould(section, r.cavity);
                          const displayMould = r.mouldTouched ? r.mould : effectiveInfo.value;
                          const isCarried = !r.mouldTouched && effectiveInfo.value !== '';
                          const isExplicitlyCleared = Boolean(r.mouldTouched && !(r.mould || '').trim());
                          const isManualNonEmpty = Boolean(r.mouldTouched && (r.mould || '').trim() !== '');
                          const baseBg = isManualNonEmpty ? '#fefce8' : isExplicitlyCleared ? '#f1f5f9' : 'transparent';
                          const baseColor = isCarried ? '#64748b' : isManualNonEmpty ? '#713f12' : C.textMain;
                          const cellTitle = isCarried
                            ? `Carried forward from ${effectiveInfo.fromDate === dateKey ? effectiveInfo.fromHour : `${effectiveInfo.fromDate} ${effectiveInfo.fromHour}`}`
                            : isExplicitlyCleared
                              ? 'Manually cleared — carry-forward stopped here'
                              : isManualNonEmpty
                                ? 'Manually entered/changed in this slot'
                                : undefined;
                          return (
                            <input
                              ref={(el) => { mouldInputRefs.current[visualIdx] = el; }}
                              type="text"
                              value={displayMould}
                              title={cellTitle}
                              onChange={(e) => onRowChange(idx, 'mould', e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  const delta = e.key === 'ArrowDown' ? 1 : -1;
                                  const targetInput = mouldInputRefs.current[visualIdx + delta];
                                  if (targetInput) {
                                    targetInput.focus();
                                    targetInput.select();
                                  }
                                }
                              }}
                              onFocus={(e) => {
                                onCellFocus?.(section, r.cavity, 'mould');
                                focusInput(e.currentTarget);
                              }}
                              onBlur={(e) => {
                                onCellBlur?.();
                                e.currentTarget.style.borderColor = 'transparent';
                                e.currentTarget.style.boxShadow = 'none';
                                e.currentTarget.style.backgroundColor = baseBg;
                                e.currentTarget.style.color = baseColor;
                              }}
                              style={{
                                ...textStyle,
                                textAlign: 'center',
                                padding: '2px 3px',
                                fontSize: '11px',
                                backgroundColor: baseBg,
                                color: baseColor,
                                fontWeight: isManualNonEmpty ? 700 : 500,
                                fontStyle: isCarried ? 'italic' : 'normal',
                              }}
                              aria-label={`Section ${section} ${r.cavity} mould`}
                            />
                          );
                        })()}
                      </td>
                      <td style={{ ...td, borderBottom: bottomBorder, borderRight: `1px solid ${BLUE.borderSoft}`, backgroundColor: 'inherit', width: 80, minWidth: 72, maxWidth: 88 }}>
                        <input
                          type="number"
                          inputMode="decimal"
                          value={r.weight}
                          onChange={(e) => onRowChange(idx, 'weight', e.target.value)}
                          onFocus={(e) => {
                            onCellFocus?.(section, r.cavity, 'weight');
                            focusInput(e.currentTarget);
                          }}
                          onBlur={(e) => {
                            onCellBlur?.();
                            e.currentTarget.style.borderColor = 'transparent';
                            e.currentTarget.style.boxShadow = 'none';
                            e.currentTarget.style.backgroundColor = 'transparent';
                            e.currentTarget.style.color = '';
                          }}
                          style={{ ...numericStyle, padding: '2px 3px', fontSize: '11px' }}
                          aria-label={`Section ${section} ${r.cavity} weight`}
                        />
                      </td>
                      <td
                        style={{ ...td, borderBottom: bottomBorder, borderRight: `1px solid ${BLUE.borderSoft}`, width: 420, minWidth: 340, maxWidth: 480, backgroundColor: 'inherit' }}
                        onFocusCapture={() => onCellFocus?.(section, r.cavity, 'defects')}
                        onBlurCapture={() => onCellBlur?.()}
                      >
                        <div className="min-w-0 max-w-full overflow-x-auto [scrollbar-width:thin]">
                          <MultiDefectDropdown
                            values={r.defects}
                            onChange={(vals) => onRowDefectsChange(idx, vals)}
                            defectGroups={defectGroups}
                            isLoading={defectsLoading}
                            placeholder="Select defect"
                            cellId={`${cellIdBase}-defects`}
                            hoveredCellId={hoveredCellId}
                            onCellHover={setHoveredCellId}
                          />
                        </div>
                      </td>
                      <td style={{ ...td, borderBottom: bottomBorder, borderRight: 'none', width: 120, minWidth: 100, maxWidth: 160, backgroundColor: 'inherit' }}>
                        <input
                          type="text"
                          value={r.remark}
                          onChange={(e) => onRowChange(idx, 'remark', e.target.value)}
                          onFocus={(e) => {
                            onCellFocus?.(section, r.cavity, 'remark');
                            focusInput(e.currentTarget);
                          }}
                          onBlur={(e) => {
                            onCellBlur?.();
                            e.currentTarget.style.borderColor = 'transparent';
                            e.currentTarget.style.boxShadow = 'none';
                            e.currentTarget.style.backgroundColor = 'transparent';
                            e.currentTarget.style.color = '';
                          }}
                          style={textStyle}
                          aria-label={`Section ${section} ${r.cavity} remark`}
                        />
                      </td>
                    </tr>
                  );
                });
              });
              mouldInputRefs.current.length = visualRowCounter;
              return flatElements;
            })()}
          </tbody>
        </table>
      </div>
      <div style={{ borderTop: `1px solid ${BLUE.border}`, backgroundColor: BLUE.headerBg, padding: '7px 12px', fontSize: '10px', color: '#475569', display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span><span style={{ fontWeight: 800, color: BLUE.headerText }}>Sections:</span> {sections.join(', ')} &nbsp;|&nbsp; <span style={{ fontWeight: 800, color: BLUE.headerText }}>Cavities:</span> {subCols.join(' / ')}</span>
        <span style={{ color: '#334155' }}>{sections.length} sections × {subCols.length} cavities</span>
      </div>
    </div>
  );
});

const EmptyState: React.FC<{ title: string; description: string }> = ({ title, description }) => {
  return (
    <div className="bg-white border border-slate-200 rounded-xl shadow-sm p-6 md:p-8">
      <div className="max-w-3xl mx-auto">
        <div className="border border-dashed border-slate-300 rounded-xl bg-slate-50/70 px-6 py-14 text-center">
          <div className="inline-flex items-center rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-[10px] font-bold tracking-[0.18em] text-blue-700 uppercase">
            Ready for Configuration
          </div>
          <h3 className="mt-5 text-xl font-semibold text-slate-800">{title}</h3>
          <p className="mt-2 text-sm text-slate-500 max-w-xl mx-auto leading-relaxed">{description}</p>
          <div className="mt-8 grid grid-cols-1 sm:grid-cols-3 gap-3 text-left">
            {['Inspection parameters', 'Data capture fields', 'Reporting outputs'].map((item) => (
              <div key={item} className="rounded-lg border border-slate-200 bg-white px-4 py-3">
                <div className="text-[11px] font-semibold text-slate-700">{item}</div>
                <div className="mt-1 text-[11px] text-slate-400">Placeholder card</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
﻿interface InspectionTableProps {
  data: MachineFormData;
  sections: number[];
  subCols: string[];
  defectGroups: DefectGroup[];
  defectsLoading: boolean;
  date: string;
  onMouldCheckChange: (shiftIndex: number, rowKey: string, key: string, value: string) => void;
  onMouldFieldChange: (
    shiftIndex: number,
    rowKey: string,
    field: 'eff' | 'weightF' | 'weightR' | 'remark',
    value: string,
  ) => void;
  onHourChange: (
    shiftIndex: number,
    rowKey: string,
    field: 'checks' | 'eff' | 'weightF' | 'weightR' | 'remark',
    value: string,
    checkKey?: string,
  ) => void;
  getHourlyDefects: (hour24: string, section: number, cavity: string) => string[];
  setHourlyDefects: (hour24: string, section: number, cavity: string, defects: string[]) => void;
}

const InspectionTable: React.FC<InspectionTableProps> = React.memo(({
  data,
  sections,
  subCols,
  defectGroups,
  defectsLoading,
  date,
  onMouldCheckChange,
  onMouldFieldChange,
  onHourChange,
  getHourlyDefects,
  setHourlyDefects,
}) => {
  const sectionColSpan = sections.length * subCols.length;
  const [hoveredCellId, setHoveredCellId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // clear hover on table scroll
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => setHoveredCellId(null);
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const thBase: React.CSSProperties = {
    padding: '3px 4px',
    color: C.headerText,
    fontWeight: 800,
    fontSize: '11px',
    letterSpacing: '0.01em',
    borderBottom: `1px solid ${C.border}`,
    borderRight: `1px solid ${C.border}`,
    backgroundColor: C.headerBg,
    textAlign: 'center',
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
  };
  const tdBase: React.CSSProperties = {
    borderBottom: `1px solid ${C.border}`,
    borderRight: `1px solid ${C.border}`,
    padding: 0,
    verticalAlign: 'middle',
    height: '34px',
    minHeight: '34px',
  };

  const headRow1Ref = useRef<HTMLTableRowElement>(null);
  const headRow2Ref = useRef<HTMLTableRowElement>(null);
  const [head1H, setHead1H] = useState(30);

  useLayoutEffect(() => {
    const measure = () => {
      if (headRow1Ref.current) setHead1H(headRow1Ref.current.getBoundingClientRect().height);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [sections.length, subCols.length]);

  const top2 = head1H;

  // helper: is this sub-column the last in its section group? (outer boundary)
  const isSectionEnd = (subIdx: number) => subIdx === subCols.length - 1;

  const sectionEndBorder = `2px solid ${C.borderStrong}`;
  const shiftEndBorder = `2px solid ${C.borderStrong}`;
  const MOULD_CHANGE_BG = '#fef9c3';
  const MOULD_CHANGE_BORDER = '#eab308';
  const MOULD_CHANGE_TEXT = '#713f12';

  // Sticky column widths (CSS vars so header/body stay aligned). Kept as narrow as possible.
  const stickyColsStyle = {
    ['--sec-label-col' as any]: '54px',
    WebkitOverflowScrolling: 'touch',
  } as React.CSSProperties & Record<string, string>;

  return (
    <div className="flex-1 min-h-0 flex flex-col" style={{ backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: '0 1px 2px rgba(0,0,0,0.04)', overflow: 'hidden' }}>
      <style>{`
        .insp-sticky-sec { width: var(--sec-label-col); min-width: var(--sec-label-col); max-width: var(--sec-label-col); left: 0 !important; }
      `}</style>
      {/* Single vertical/horizontal scroll container; no ancestor overflow-hidden clips sticky thead inside this scroll area */}
      <div
        ref={scrollRef}
        className="insp-sticky-vars flex-1 min-h-0 w-full overflow-auto"
        style={{ ...stickyColsStyle, borderRadius: 8, minHeight: 0 }}
        onScroll={() => setHoveredCellId(null)}
      >
        <table style={{ width: '100%', minWidth: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '11px', tableLayout: 'auto' }}>
        <thead>
          <tr ref={headRow1Ref}>
            <th rowSpan={2} className="insp-sticky-sec" style={{ ...thBase, position: 'sticky', top: 0, left: 0, zIndex: 30, textAlign: 'left', padding: '4px 6px', boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder, backgroundColor: C.headerBg }}>Sections</th>
            {sections.map((section) => (
              <th
                key={`sec-${section}`}
                colSpan={subCols.length}
                style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: subCols.length * 48, fontSize: '11px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder, backgroundColor: C.headerBg }}
              >
                {section}
              </th>
            ))}
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 52, width: 52, boxShadow: `inset 0 -1px 0 ${C.border}`, backgroundColor: C.headerBg }}>Eff%</th>
            <th colSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 100, boxShadow: `inset 0 -1px 0 ${C.border}`, backgroundColor: C.headerBg }}>Weight</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 130, borderRight: 'none', boxShadow: `inset 0 -1px 0 ${C.border}`, backgroundColor: C.headerBg }}>Remark</th>
          </tr>
          <tr ref={headRow2Ref}>
            {sections.flatMap((section) =>
              subCols.map((sub, subIdx) => (
                <th key={`sub-${section}-${sub}`} style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 48, padding: '2px 2px', fontSize: '11px', color: '#334155', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: isSectionEnd(subIdx) ? sectionEndBorder : `1px solid ${C.border}`, backgroundColor: C.headerBg }}>
                  {sub}
                </th>
              )),
            )}
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 50, width: 50, fontSize: '11px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, backgroundColor: C.headerBg }}>F</th>
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 50, width: 50, fontSize: '11px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, backgroundColor: C.headerBg }}>R</th>
          </tr>
        </thead>
        <tbody>

          {data.shifts.map((shift, shiftIndex) => {
            const shiftLabel = SHIFT_LABELS[shiftIndex];
            const rows = shift.rows;
            const rowBg = SHIFT_ROW_BG[shiftIndex] ?? '#ffffff';
            return (
              <React.Fragment key={shiftLabel}>
                {rows.map((row, rowIndex) => {
                  const isLastInShift = rowIndex === rows.length - 1;
                  const rowBottom = isLastInShift ? shiftEndBorder : `1px solid ${C.border}`;
                  const isMould = row.kind === 'mould';
                  const hourRow = row.kind === 'hour' ? row : null;
                  const mouldRow = row.kind === 'mould' ? row : null;
                  const label = isMould ? 'Mould' : (hourRow?.time ?? '');
                  const rowKey = row.key;
                  const isEven = rowIndex % 2 === 0;
                  const bg = isMould ? rowBg : (isEven ? C.white : '#f8fafc');
                  const stickyBg = isMould ? rowBg : 'inherit';

                  return (
                    <tr
                      key={`${shiftLabel}-${rowKey}`}
                      style={{ backgroundColor: bg }}
                      onMouseEnter={(e) => { if (!isMould) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                      onMouseLeave={(e) => { if (!isMould) e.currentTarget.style.backgroundColor = bg; }}
                    >
                      <td
                        className="insp-sticky-sec"
                        style={{
                          ...tdBase,
                          position: 'sticky',
                          zIndex: 10,
                          backgroundColor: stickyBg,
                          fontWeight: isMould ? 800 : 700,
                          fontSize: '11px',
                          padding: '4px 6px',
                          color: isMould ? C.textMain : '#334155',
                          whiteSpace: 'nowrap',
                          fontVariantNumeric: 'tabular-nums',
                          borderRight: sectionEndBorder,
                          borderBottom: rowBottom,
                        }}
                        title={isMould && mouldRow?.jobName ? `Mould change: ${mouldRow.jobName}` : undefined}
                      >
                        {label}
                      </td>
                      {sections.flatMap((section) =>
                        subCols.map((sub, subIdx) => {
                          const k = cellKey(section, sub);
                          const borderRight = isSectionEnd(subIdx) ? sectionEndBorder : `1px solid ${C.border}`;
                          if (isMould) {
                            const changed = !!mouldRow?.changedKeys?.[k];
                            return (
                              <td
                                key={`${rowKey}-${k}`}
                                style={{
                                  ...tdBase,
                                  backgroundColor: changed ? MOULD_CHANGE_BG : bg,
                                  borderRight,
                                  borderBottom: rowBottom,
                                  padding: '4px 4px',
                                  textAlign: 'center',
                                  fontSize: 12,
                                  fontWeight: 800,
                                  color: changed ? MOULD_CHANGE_TEXT : C.textMain,
                                  fontVariantNumeric: 'tabular-nums',
                                  boxShadow: changed ? `inset 0 0 0 1.5px ${MOULD_CHANGE_BORDER}` : undefined,
                                }}
                                title={changed ? `Mould changed (${section}${sub}: ${mouldRow?.checks[k] || 'cleared'})` : undefined}
                              >
                                {mouldRow?.checks[k] ?? ''}
                              </td>
                            );
                          }
                          const hour24 = hourRow?.time ?? '';
                          const syncedDefs = hour24 ? getHourlyDefects(hour24, section, sub) : [];
                          // Source of truth: hourly defects (multi). Fall back to any legacy single value only when no hourly date/entry.
                          const legacy = (hourRow?.values.checks[k] ?? '').trim();
                          const values = syncedDefs.length > 0 ? syncedDefs : (legacy ? [legacy] : []);
                          return (
                            <td key={`${rowKey}-${k}`} style={{ ...tdBase, backgroundColor: 'inherit', borderRight, borderBottom: rowBottom, padding: '2px 4px', verticalAlign: 'middle' }}>
                              <div style={{ minHeight: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 4 }}>
                                {values.length === 0 ? (
                                  <span style={{ color: '#94a3b8', fontSize: 11 }}>&nbsp;</span>
                                ) : values.map((v) => {
                                  const st = resolveDefectStyle(v, defectGroups);
                                  return (
                                    <span
                                      key={`${rowKey}-${k}-${v}`}
                                      title={v}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        maxWidth: '100%',
                                        padding: '1px 6px',
                                        borderRadius: 4,
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        lineHeight: 1.3,
                                        backgroundColor: st?.bg ?? '#f1f5f9',
                                        color: st?.color ?? C.textMain,
                                        border: `1px solid ${st?.border ?? '#cbd5e1'}`,
                                        whiteSpace: 'nowrap',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                      }}
                                    >
                                      {v}
                                    </span>
                                  );
                                })}
                              </div>
                            </td>
                          );
                        }),
                      )}
                      <td style={{ ...tdBase, backgroundColor: isMould ? bg : 'inherit', borderBottom: rowBottom }}>
                        {isMould ? (
                          <input type="number" inputMode="decimal" style={numericStyle} value={mouldRow?.eff ?? ''} onChange={(e) => onMouldFieldChange(shiftIndex, rowKey, 'eff', e.target.value)} onFocus={(e)=>focusInput(e.currentTarget)} onBlur={(e)=>{e.currentTarget.style.borderColor='transparent'; e.currentTarget.style.boxShadow='none'; e.currentTarget.style.backgroundColor='transparent'; e.currentTarget.style.color='';}} aria-label={`${shiftLabel} ${label} efficiency`} />
                        ) : (
                          <DefectDropdown value={hourRow?.values.eff ?? ''} onChange={(v) => onHourChange(shiftIndex, rowKey, 'eff', v)} defectGroups={defectGroups} isLoading={defectsLoading} align="center" cellId={`${shiftIndex}-${rowKey}-eff`} hoveredCellId={hoveredCellId} onCellHover={setHoveredCellId} />
                        )}
                      </td>
                      <td style={{ ...tdBase, backgroundColor: isMould ? bg : 'inherit', borderBottom: rowBottom }}>
                        {isMould ? (
                          <input type="number" inputMode="decimal" style={numericStyle} value={mouldRow?.weightF ?? ''} onChange={(e) => onMouldFieldChange(shiftIndex, rowKey, 'weightF', e.target.value)} onFocus={(e)=>focusInput(e.currentTarget)} onBlur={(e)=>{e.currentTarget.style.borderColor='transparent'; e.currentTarget.style.boxShadow='none'; e.currentTarget.style.backgroundColor='transparent'; e.currentTarget.style.color='';}} aria-label={`${shiftLabel} ${label} weight front`} />
                        ) : (
                          <DefectDropdown value={hourRow?.values.weightF ?? ''} onChange={(v) => onHourChange(shiftIndex, rowKey, 'weightF', v)} defectGroups={defectGroups} isLoading={defectsLoading} align="center" cellId={`${shiftIndex}-${rowKey}-wf`} hoveredCellId={hoveredCellId} onCellHover={setHoveredCellId} />
                        )}
                      </td>
                      <td style={{ ...tdBase, backgroundColor: isMould ? bg : 'inherit', borderBottom: rowBottom }}>
                        {isMould ? (
                          <input type="number" inputMode="decimal" style={numericStyle} value={mouldRow?.weightR ?? ''} onChange={(e) => onMouldFieldChange(shiftIndex, rowKey, 'weightR', e.target.value)} onFocus={(e)=>focusInput(e.currentTarget)} onBlur={(e)=>{e.currentTarget.style.borderColor='transparent'; e.currentTarget.style.boxShadow='none'; e.currentTarget.style.backgroundColor='transparent'; e.currentTarget.style.color='';}} aria-label={`${shiftLabel} ${label} weight rear`} />
                        ) : (
                          <DefectDropdown value={hourRow?.values.weightR ?? ''} onChange={(v) => onHourChange(shiftIndex, rowKey, 'weightR', v)} defectGroups={defectGroups} isLoading={defectsLoading} align="center" cellId={`${shiftIndex}-${rowKey}-wr`} hoveredCellId={hoveredCellId} onCellHover={setHoveredCellId} />
                        )}
                      </td>
                      <td style={{ ...tdBase, backgroundColor: isMould ? bg : 'inherit', borderRight: 'none', borderBottom: rowBottom, minWidth: 180 }}>
                        {isMould ? (
                          <input type="text" style={textStyle} value={mouldRow?.remark ?? ''} onChange={(e) => onMouldFieldChange(shiftIndex, rowKey, 'remark', e.target.value)} onFocus={(e)=>focusInput(e.currentTarget)} onBlur={(e)=>{e.currentTarget.style.borderColor='transparent'; e.currentTarget.style.boxShadow='none'; e.currentTarget.style.backgroundColor='transparent'; e.currentTarget.style.color='';}} aria-label={`${shiftLabel} ${label} remark`} />
                        ) : (
                          <DefectDropdown value={hourRow?.values.remark ?? ''} onChange={(v) => onHourChange(shiftIndex, rowKey, 'remark', v)} defectGroups={defectGroups} isLoading={defectsLoading} align="left" cellId={`${shiftIndex}-${rowKey}-remark`} hoveredCellId={hoveredCellId} onCellHover={setHoveredCellId} />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </React.Fragment>
            );
          })}
﻿        </tbody>
        </table>
      </div>
      <div style={{ borderTop: `1px solid ${C.border}`, backgroundColor: C.headerBg, padding: '6px 12px', fontSize: '10px', color: C.textMuted, display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span><span style={{ fontWeight: 700, color: C.textMain }}>Sections:</span> {sections.join(', ')} &nbsp;|&nbsp; <span style={{ fontWeight: 700, color: C.textMain }}>Sub-columns:</span> {subCols.join(' / ')}</span>
        <span>{SHIFT_LABELS.length} shifts × (1 mould + 8 hourly rows) · 07:00–06:00</span>
      </div>
    </div>
  );
});

const normalizeDateKey = (value?: string | null): string => {
  const trimmed = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : getTodayLocalDate();
};

export const ColdandHotEndInspectionReport: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TopTab>('hourly-hot-end');
  const [activeMachine, setActiveMachine] = useState<MachineId>(1);
  const [formData, setFormData] = useState<Record<MachineId, MachineFormData>>(() => makeInitialData());
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle', message: '' });
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Hourly Hotend Inspection Report: hourlyData holds live edits; committedHourlyData holds saved/hydrated snapshot synced across views.
  const [activeHourlyMachine, setActiveHourlyMachine] = useState<MachineId>(1);
  const [activeHourlyHour, setActiveHourlyHour] = useState<string>(() => getLiveHourSlot());
  const [hourlyData, setHourlyData] = useState<Record<MachineId, HourlyHotEndMachineData>>(() => makeInitialHourlyData());
  const [committedHourlyData, setCommittedHourlyData] = useState<Record<MachineId, HourlyHotEndMachineData>>(() => makeInitialHourlyData());
  const [hourlySaveStatus, setHourlySaveStatus] = useState<SaveStatus>({ kind: 'idle', message: '' });
  const [hourlySaving, setHourlySaving] = useState(false);
  const [hourlyDataLoading, setHourlyDataLoading] = useState(false);
  const [hourlyLoadError, setHourlyLoadError] = useState<string | null>(null);
  const [hourlyReloadTick, setHourlyReloadTick] = useState(0);
  const [registerRefreshTick, setRegisterRefreshTick] = useState(0);
  const [lastUpdatedAlert, setLastUpdatedAlert] = useState<MachineViewLastUpdatedAlert | null>(null);
  const [syncAlertBanner, setSyncAlertBanner] = useState<{
    machineId: MachineId;
    date: string;
    hourSlot: string;
    hourKey: string;
    message: string;
  } | null>(null);
  const [pushStatus, setPushStatus] = useState<PushStatusSummary | null>(null);
  const loadedDatesRef = useRef<Set<string>>(new Set());
  const saveRequestVersionRef = useRef(0);
  const liveEditVersionRef = useRef(0);
  const clientIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const seqByKeyRef = useRef<Record<string, number>>({});
  const focusedCellRef = useRef<{
    date: string;
    machineId: MachineId;
    hourSlot: string;
    section: number;
    cavity: string;
    field: 'mould' | 'weight' | 'remark' | 'defects';
  } | null>(null);
  const lastFallbackSyncRef = useRef<number>(0);
  const refreshInFlightRef = useRef(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [lastSyncedTimeLabel, setLastSyncedTimeLabel] = useState<string>('');
  const [syncedChangeoverKeys, setSyncedChangeoverKeys] = useState<Record<string, boolean>>({});
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [hourlyProductName, setHourlyProductName] = useState<string>('');
  const [hourlyProductByHour, setHourlyProductByHour] = useState<Record<string, string>>({});
  const [hourlyProductLoading, setHourlyProductLoading] = useState(false);
  const [dbEmployees, setDbEmployees] = useState<EmployeeItem[]>([]);
  const [shiftStaffPool, setShiftStaffPool] = useState<string[]>([]);

  // Machine View uses same source of truth; defaults to currently selected hourly hour/date
  const [machineViewHour, setMachineViewHour] = useState<string>(() => getLiveHourSlot());
  const [machineViewDate, setMachineViewDate] = useState<string>(() => getTodayLocalDate());

  // Manual-override flags: once user changes date/hour, do not auto-overwrite with live clock.
  const [registerDateTouched, setRegisterDateTouched] = useState(false);
  const [hourlyDateTouched, setHourlyDateTouched] = useState(false);
  const [machineViewDateTouched, setMachineViewDateTouched] = useState(false);
  const [hourTouched, setHourTouched] = useState(false);

  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);
  const [defectsLoading, setDefectsLoading] = useState(false);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsByMachineDate, setJobsByMachineDate] = useState<Record<string, Record<string, HourJobInfo>[]>>({});
  const [changeoverValidationAttempted, setChangeoverValidationAttempted] = useState(false);
  const [appHeaderH, setAppHeaderH] = useState(64);

  useEffect(() => {
    let mounted = true;
    setDefectsLoading(true);
    qualityRepository
      .getDefects(true)
      .then((defects) => { if (!mounted) return; setDefectGroups(groupDefectsByType(defects)); })
      .catch(() => { if (!mounted) return; setDefectGroups([]); })
      .finally(() => { if (mounted) setDefectsLoading(false); });
    repackingRepository
      .getEmployees()
      .then((emps) => { if (mounted && Array.isArray(emps)) setDbEmployees(emps); })
      .catch(() => { if (mounted) setDbEmployees([]); });
    return () => { mounted = false; };
  }, []);

  // Check Web Push status on this device so we can show an inline hint near Save if disabled.
  useEffect(() => {
    let cancelled = false;
    const refreshPushStatus = () => {
      getPushStatusSummary()
        .then((summary) => {
          if (!cancelled) setPushStatus(summary);
        })
        .catch(() => {});
    };
    refreshPushStatus();
    window.addEventListener('focus', refreshPushStatus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refreshPushStatus);
    };
  }, []);

  // Support deep links from push notifications: #/hot-cold-inspection?tab=machine-view&machine=1&date=YYYY-MM-DD&hour=3-4%20AM
  useEffect(() => {
    const applyHashParams = () => {
      const hash = window.location.hash || '';
      const qIdx = hash.indexOf('?');
      if (qIdx === -1) return;
      const params = new URLSearchParams(hash.slice(qIdx + 1));
      const tabParam = params.get('tab');
      const machineParam = Number(params.get('machine'));
      const dateParam = params.get('date');
      const hourParam = params.get('hour');

      if (tabParam === 'machine-view' || tabParam === 'hourly-hot-end' || tabParam === 'hot-end' || tabParam === 'cold-end') {
        setActiveTab(tabParam);
      }
      if (machineParam === 1 || machineParam === 2 || machineParam === 3 || machineParam === 4) {
        setActiveHourlyMachine(machineParam);
      }
      if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        setMachineViewDateTouched(true);
        setMachineViewDate(dateParam);
        setHourlyDateTouched(true);
        setHourlyData((prev) => {
          const next = { ...prev };
          (MACHINES as MachineId[]).forEach((m) => {
            next[m] = { ...next[m], date: dateParam };
          });
          return next;
        });
        setCommittedHourlyData((prev) => {
          const next = { ...prev };
          (MACHINES as MachineId[]).forEach((m) => {
            next[m] = { ...next[m], date: dateParam };
          });
          return next;
        });
      }
      if (hourParam) {
        const resolved = resolveSlotKeyFromParam(hourParam);
        if (resolved) {
          setHourTouched(true);
          setMachineViewHour(resolved);
          setActiveHourlyHour(resolved);
        }
      }
    };

    applyHashParams();
    window.addEventListener('hashchange', applyHashParams);
    return () => window.removeEventListener('hashchange', applyHashParams);
  }, []);

  useLayoutEffect(() => {
    const measure = () => {
      const header = document.querySelector('.app-header') as HTMLElement | null;
      setAppHeaderH(header ? Math.round(header.getBoundingClientRect().height) : 64);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Live defaults on initial mount only (no overwrite after manual user change)
  useEffect(() => {
    const today = getTodayLocalDate();
    const liveHour = getLiveHourSlot();
    if (!hourTouched) {
      setActiveHourlyHour(liveHour);
      setMachineViewHour(liveHour);
    }
    if (!machineViewDateTouched) setMachineViewDate((d) => d || today);
    if (!registerDateTouched) {
      setFormData((prev) => {
        let changed = false;
        const next = { ...prev } as Record<MachineId, MachineFormData>;
        (MACHINES as MachineId[]).forEach((m) => {
          if (!next[m].date) { next[m] = { ...next[m], date: today }; changed = true; }
        });
        return changed ? next : prev;
      });
    }
    if (!hourlyDateTouched) {
      setHourlyData((prev) => {
        let changed = false;
        const next = { ...prev } as Record<MachineId, HourlyHotEndMachineData>;
        (MACHINES as MachineId[]).forEach((m) => {
          if (!next[m].date) { next[m] = { ...next[m], date: today }; changed = true; }
        });
        return changed ? next : prev;
      });
      setCommittedHourlyData((prev) => {
        let changed = false;
        const next = { ...prev } as Record<MachineId, HourlyHotEndMachineData>;
        (MACHINES as MachineId[]).forEach((m) => {
          if (!next[m].date) { next[m] = { ...next[m], date: today }; changed = true; }
        });
        return changed ? next : prev;
      });
    }
    // run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentMachineData = formData[activeMachine];
  const layout = useMemo(() => getLayout(activeMachine), [activeMachine]);
  const currentHourlyData = hourlyData[activeHourlyMachine];

  // Sync defaults for Machine View selectors from hourly tab context (always YYYY-MM-DD)
  const effectiveMachineViewDate = normalizeDateKey(machineViewDate || currentHourlyData.date || currentMachineData.date);
  const effectiveMachineViewHour = machineViewHour || activeHourlyHour;

  const ensureHourlySlot = (prev: Record<MachineId, HourlyHotEndMachineData>, machineId: MachineId, date: string, hour: string) => {
    const dk = normalizeDateKey(date);
    const machine = prev[machineId];
    const byDate = machine.byDateHour[dk] ?? makeHourRowsMap(machineId);
    const hourRows = byDate[hour] ?? makeHourlyRows(machineId);
    return { machine, byDate, hourRows };
  };

  // --- Source-of-truth accessors for Hourly Hotend / Register / Machine View ---
  const readHourlyDefectsFrom = useCallback((
    source: Record<MachineId, HourlyHotEndMachineData>,
    machineId: MachineId,
    date: string,
    hour24: string,
    section: number,
    cavity: string,
  ): string[] => {
    const dk = normalizeDateKey(date);
    const slot = registerHourToSlot(hour24);
    if (!slot) return [];
    const byDate = source[machineId]?.byDateHour?.[dk];
    if (!byDate) return [];
    const co = source[machineId]?.changeoverByDate?.[dk];
    const splitKeys = getSplitSlotInfos(co)
      .filter((s) => s.baseSlot === slot)
      .map((s) => s.key);
    const candidateSlots = splitKeys.length > 0 ? [...splitKeys, slot] : [slot];
    const collected: string[] = [];
    for (const sKey of candidateSlots) {
      const rows = byDate[sKey];
      if (!rows) continue;
      const row = rows.find((r) => r.section === section && r.cavity === cavity);
      if (row?.defects?.length) {
        for (const d of row.defects) {
          if (d && !collected.includes(d)) collected.push(d);
        }
      }
    }
    return collected;
  }, []);

  const getHourlyDefectsFor = useCallback((machineId: MachineId, date: string, hour24: string, section: number, cavity: string): string[] => {
    return readHourlyDefectsFrom(committedHourlyData, machineId, date, hour24, section, cavity);
  }, [committedHourlyData, readHourlyDefectsFrom]);

  const readEffectiveMouldInfoFrom = useCallback((
    source: Record<MachineId, HourlyHotEndMachineData>,
    machineId: MachineId,
    date: string,
    slot: string,
    section: number,
    cavity: string,
  ): { value: string; source: HourlyMouldSource; fromDate?: string; fromHour?: string } => {
    const dk = normalizeDateKey(date);
    const byDateHour = source[machineId]?.byDateHour;
    return getEffectiveMouldForCell(byDateHour, dk, slot, section, cavity);
  }, []);

  const getEffectiveMouldInfoFor = useCallback((
    machineId: MachineId,
    date: string,
    slot: string,
    section: number,
    cavity: string,
  ): { value: string; source: HourlyMouldSource; fromDate?: string; fromHour?: string } => {
    return readEffectiveMouldInfoFrom(hourlyData, machineId, date, slot, section, cavity);
  }, [hourlyData, readEffectiveMouldInfoFrom]);

  const getEffectiveMouldFor = useCallback((machineId: MachineId, date: string, slot: string, section: number, cavity: string): string => {
    return getEffectiveMouldInfoFor(machineId, date, slot, section, cavity).value;
  }, [getEffectiveMouldInfoFor]);

  const getCommittedMouldFor = useCallback((machineId: MachineId, date: string, slot: string, section: number, cavity: string): string => {
    return readEffectiveMouldInfoFrom(committedHourlyData, machineId, date, slot, section, cavity).value;
  }, [committedHourlyData, readEffectiveMouldInfoFrom]);

  const buildSyncedShiftsForMachine = useCallback((
    machine: MachineFormData,
    machineId: MachineId,
    jobsByTimeByShift: Record<string, HourJobInfo>[],
  ): ShiftValues[] => {
    const dk = normalizeDateKey(machine.date);
    const { sections, subCols } = getLayout(machineId);

    const buildSlotMap = (targetDateKey: string, slot: string): Record<string, string> => {
      const mm: Record<string, string> = {};
      for (const sec of sections) {
        for (const sub of subCols) {
          mm[cellKey(sec, sub)] = getCommittedMouldFor(machineId, targetDateKey, slot, sec, sub);
        }
      }
      return mm;
    };

    const co = committedHourlyData[machineId]?.changeoverByDate?.[dk];
    const splitsByBase = getSplitSlotInfos(co);

    const mouldByTimeByShift: Record<string, Record<string, string>>[] = [0, 1, 2].map((si) => {
      const map: Record<string, Record<string, string>> = {};
      for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) {
        const baseSlot = registerHourToSlot(t);
        if (!baseSlot) continue;
        const matchingSplits = splitsByBase.filter((s) => s.baseSlot === baseSlot);
        const endSplit = matchingSplits.find((s) => s.kind === 'end');
        const startSplit = matchingSplits.find((s) => s.kind === 'start');
        const effectiveSlot = endSplit?.key ?? startSplit?.key ?? baseSlot;
        map[t] = buildSlotMap(dk, effectiveSlot);
      }
      return map;
    });

    const prevShiftLastMaps: (Record<string, string> | undefined)[] = [
      buildSlotMap(addDaysKey(dk, -1), '6 AM'),
      mouldByTimeByShift[0]?.['14:00'],
      mouldByTimeByShift[1]?.['22:00'],
    ];

    return machine.shifts.map((shift, si) => {
      const jobsByTime = jobsByTimeByShift[si] ?? {};
      const mouldByTime = mouldByTimeByShift[si] ?? {};
      const nextRows = buildShiftRows(si, shift.rows, jobsByTime, mouldByTime, sections, subCols, prevShiftLastMaps[si]);
      return { rows: nextRows };
    });
  }, [getCommittedMouldFor, committedHourlyData]);

  // Machine View reads from committed Hourly Hotend snapshot for selected date+hour
  const machineConfigs = useMemo<MachineConfig[]>(() => {
    const dateKeyNorm = normalizeDateKey(effectiveMachineViewDate);
    const slot = effectiveMachineViewHour;
    return DEFAULT_MACHINE_CONFIGS.map((machineConfig) => {
      const machineId = machineConfig.id as MachineId;
      const sourceRows = committedHourlyData[machineId]?.byDateHour?.[dateKeyNorm]?.[slot] ?? [];

      const rows: SectionRow[] = machineConfig.rows.map((row) => {
        let rowHasDefect = false;
        const cells: GobCell[] = row.cells.map((cell) => {
          const entry = sourceRows.find((r) => r.section === row.section && r.cavity === cell.gob);
          const defects = (entry?.defects ?? []).filter((d) => d && d.trim());
          const mouldNo = getCommittedMouldFor(machineId, dateKeyNorm, slot, row.section, cell.gob);

          const base: GobCell = {
            ...cell,
            mouldNo: mouldNo || undefined,
            cavityId: undefined,
            defectName: undefined,
            defectCount: 0,
            defectBg: undefined,
            defectColor: undefined,
            defectBorder: undefined,
            defectCategory: undefined,
            status: 'idle',
          };

          if (defects.length === 0) return base;

          rowHasDefect = true;
          const uniqueDefects = Array.from(new Set(defects));
          const latestDefect = uniqueDefects[uniqueDefects.length - 1];
          const meta = resolveDefectMeta(latestDefect, defectGroups);
          const style = meta ?? CUSTOM_DEFECT_STYLE;

          return {
            ...base,
            status: 'defect',
            defectCount: uniqueDefects.length,
            defectName: uniqueDefects.join(', '),
            defectBg: style.bg,
            defectColor: style.color,
            defectBorder: style.border,
            defectCategory: meta?.group,
          };
        });

        return rowHasDefect ? { ...row, status: 'defect', cells } : { ...row, status: 'idle', cells };
      });

      const hasAnyDefect = rows.some((r) => r.status === 'defect');
      return {
        ...machineConfig,
        status: hasAnyDefect ? 'defect' : 'idle',
        rows,
      };
    });
  }, [committedHourlyData, defectGroups, effectiveMachineViewDate, effectiveMachineViewHour, getCommittedMouldFor]);

  // Resolve job/bottle names from ERP context. Keep IDs intact; display bottle/product names.
  const erp = useERP();
  const erpJobs = erp.jobs ?? [];
  const erpHistory = erp.productionHistory ?? [];
  const bottleNameById = useMemo(() => {
    const map = new Map<string, string>();
    const add = (idRaw: unknown, nameRaw: unknown) => {
      const id = String(idRaw ?? '').trim();
      const name = String(nameRaw ?? '').trim();
      if (!id || !name) return;
      const key = id.toLowerCase();
      if (!map.has(key)) map.set(key, name);
      // also support normalized job-id style keys (strip spaces/case)
      const norm = normalizeJobId(id).toLowerCase();
      if (norm && !map.has(norm)) map.set(norm, name);
    };

    // Bottle master (global + per-machine) - canonical bottle names
    const allBottles = [
      ...((erp as any).bottles ?? []),
      ...Object.values(((erp as any).bottlesByMachine ?? {}) as Record<string, Array<{ id?: string; name?: string }>>).flat(),
    ] as Array<{ id?: string; name?: string; bottleName?: string; bottle_name?: string; productName?: string }>;
    for (const b of allBottles) {
      add((b as any).id, (b as any).name ?? (b as any).bottleName ?? (b as any).bottle_name ?? (b as any).productName);
      // allow resolving when a name was mistakenly stored as value
      add((b as any).name, (b as any).name);
    }

    // Jobs/history may carry bottle IDs and bottle/product names
    const all = [...(erpHistory || []), ...(erpJobs || [])] as any[];
    for (const j of all) {
      const bottleName = String(j?.bottleName ?? j?.bottle_name ?? j?.productName ?? j?.product_name ?? '').trim();
      const jobName = String(j?.jobName ?? j?.name ?? '').trim();
      const preferred = bottleName || jobName;
      add(j?.bottleId ?? j?.bottle_id, preferred);
      add(j?.jobId ?? j?.id ?? j?.jobNumber, preferred);
      // if record has explicit bottleName, also map jobName->bottleName for display normalization
      if (bottleName && jobName) add(jobName, bottleName);
    }
    return map;
  }, [erp, erpJobs, erpHistory]);

  const resolveBottleName = useCallback((raw: string): string => {
    const val = String(raw ?? '').trim();
    if (!val) return '';
    const direct = bottleNameById.get(val.toLowerCase());
    if (direct) return direct;
    const norm = normalizeJobId(val).toLowerCase();
    if (norm) {
      const byNorm = bottleNameById.get(norm);
      if (byNorm) return byNorm;
    }
    return val;
  }, [bottleNameById]);

  const jobNameById = useMemo(() => {
    const map = new Map<string, string>();
    const all = [...(erpHistory || []), ...(erpJobs || [])];
    for (const j of all) {
      const jid = normalizeJobId((j as any).jobId ?? (j as any).id ?? (j as any).jobNumber);
      const jnum = normalizeJobId((j as any).jobNumber);
      const bottleName = String((j as any).bottleName ?? (j as any).bottle_name ?? (j as any).productName ?? (j as any).product_name ?? '').trim();
      const jobName = String((j as any).jobName ?? (j as any).name ?? '').trim();
      const name = bottleName || jobName; // prefer bottle/product name for UI display
      if (jid && name) map.set(jid, name);
      if (jnum && name && !map.has(jnum)) map.set(jnum, name);
    }
    return map;
  }, [erpJobs, erpHistory]);

  const resolveJobName = useCallback((jobId: string): string => {
    const id = normalizeJobId(jobId);
    if (!id) return '';
    const byJob = jobNameById.get(id);
    if (byJob) return byJob;
    const byBottle = resolveBottleName(id);
    if (byBottle && byBottle !== id) return byBottle;
    return id;
  }, [jobNameById, resolveBottleName]);

  // Fetch hourly production report jobs when machine or date changes (decoupled from hourlyData keystrokes).
  useEffect(() => {
    const date = normalizeDateKey(currentMachineData.date);
    const cacheKey = `${activeMachine}|${date}`;

    const makeEmptyJobs = (): Record<string, HourJobInfo>[] =>
      [0, 1, 2].map((si) => {
        const m: Record<string, HourJobInfo> = {};
        for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) m[t] = { time: t, jobId: '', jobName: '' };
        return m;
      });

    let cancelled = false;
    setJobsLoading(true);
    (async () => {
      let jobsByTimeByShift = makeEmptyJobs();
      try {
        const res = await qualityRepository.load(date);
        if (cancelled) return;
        if (res.ok) {
          const machineKey = String(activeMachine);
          const machineHourly = (res.hourly?.[machineKey] ?? {}) as Record<string, any>;
          jobsByTimeByShift = [0, 1, 2].map((si) => {
            const map: Record<string, HourJobInfo> = {};
            for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) {
              const apiKey = toApiTimeKey(t);
              const entry = machineHourly?.[apiKey];
              const jobId = normalizeJobId(entry?.job_id);
              const jobName = resolveJobName(jobId);
              map[t] = { time: t, jobId, jobName };
            }
            return map;
          });
        } else {
          setSaveStatus({ kind: 'error', message: res.error || 'Could not load Hourly Production Report jobs for this date.' });
        }
      } catch (err) {
        if (!cancelled) setSaveStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Could not load Hourly Production Report jobs.' });
      } finally {
        if (!cancelled) {
          setJobsByMachineDate((prev) => ({ ...prev, [cacheKey]: jobsByTimeByShift }));
          setJobsLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [activeMachine, currentMachineData.date, resolveJobName, registerRefreshTick]);

  // Synchronously sync committed Hourly Hotend mould numbers + loaded jobs into Register rows.
  useEffect(() => {
    const date = normalizeDateKey(currentMachineData.date);
    const cacheKey = `${activeMachine}|${date}`;
    const jobsByTimeByShift = jobsByMachineDate[cacheKey] ?? [];
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const nextShifts = buildSyncedShiftsForMachine(machine, activeMachine, jobsByTimeByShift);
      return { ...prev, [activeMachine]: { ...machine, shifts: nextShifts } };
    });
  }, [activeMachine, currentMachineData.date, committedHourlyData, jobsByMachineDate, buildSyncedShiftsForMachine]);

  // Hourly Hotend Inspection Report: resolve Product name (per hour + machine fallback) & any saved shift staff names
  useEffect(() => {
    const date = currentHourlyData.date;
    if (!date) {
      setHourlyProductName('');
      setHourlyProductByHour({});
      return;
    }
    let cancelled = false;
    setHourlyProductLoading(true);
    (async () => {
      try {
        const res = await qualityRepository.load(date);
        if (cancelled) return;
        if (!res.ok) {
          setHourlyProductName('');
          setHourlyProductByHour({});
          return;
        }
        const machineKey = String(activeHourlyMachine);
        const machineHourly = (res.hourly?.[machineKey] ?? {}) as Record<string, any>;
        const byHour: Record<string, string> = {};
        let found = '';
        for (let si = 0; si < SHIFT_HOUR_LABELS.length; si++) {
          for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) {
            const apiKey = toApiTimeKey(t);
            const entry = machineHourly?.[apiKey];
            const jobId = normalizeJobId(entry?.job_id);
            const name = resolveJobName(jobId);
            if (name) {
              byHour[t] = name;
              if (!found) found = name;
            }
          }
        }
        // Collect supervisor / executive names from quality shift assignments as extra staff pool
        const extraNames: string[] = [];
        Object.values(res.shifts ?? {}).forEach((sh) => {
          const sup = String(sh?.supervisor ?? '').trim();
          const exec = String(sh?.executive ?? '').trim();
          if (sup) extraNames.push(sup);
          if (exec) extraNames.push(exec);
        });
        if (extraNames.length > 0) {
          setShiftStaffPool((prev) => Array.from(new Set([...prev, ...extraNames])));
        }
        setHourlyProductByHour(byHour);
        setHourlyProductName(found);
      } catch {
        if (!cancelled) {
          setHourlyProductName('');
          setHourlyProductByHour({});
        }
      } finally {
        if (!cancelled) setHourlyProductLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeHourlyMachine, currentHourlyData.date, resolveJobName]);

  // Single batched hydration for ALL 4 machines across [targetDate - 1, targetDate].
  // Reused by Hourly Hotend Report, Machine View, and Most Occurring Defects (24h).
  const activeTargetDate = normalizeDateKey(
    activeTab === 'machine-view' ? effectiveMachineViewDate : currentHourlyData.date,
  );
  const prevTargetDate = addDaysKey(activeTargetDate, -1);

  const mergeHydrateResponse = useCallback((
    resp: HourlyHotEndHydrateResponse,
    targetDates: string[],
    opts: { skipFocusedLive?: boolean } = {},
  ) => {
    if (resp.seqByKey) {
      for (const [k, sVal] of Object.entries(resp.seqByKey)) {
        seqByKeyRef.current[k] = Math.max(seqByKeyRef.current[k] ?? 0, Number(sVal) || 0);
      }
    }

    const entriesByMachineDate = new Map<string, typeof resp.entries>();
    for (const entry of (resp.entries ?? [])) {
      const key = `${entry.machineId}|${entry.date}`;
      const list = entriesByMachineDate.get(key) ?? [];
      list.push(entry);
      entriesByMachineDate.set(key, list);
    }

    const staffByMachineDate = new Map<string, NonNullable<typeof resp.shiftStaff>>();
    for (const sr of (resp.shiftStaff ?? [])) {
      const key = `${sr.machineId}|${sr.date}`;
      const list = staffByMachineDate.get(key) ?? [];
      list.push(sr);
      staffByMachineDate.set(key, list);
    }

    const changeoverByMachineDate = new Map<string, NonNullable<typeof resp.changeovers>[number]>();
    const syncedCoKeys: string[] = [];
    for (const co of (resp.changeovers ?? [])) {
      const k = `${co.machineId}|${co.date}`;
      changeoverByMachineDate.set(k, co);
      syncedCoKeys.push(`${co.date}|${co.machineId}`);
    }
    if (syncedCoKeys.length > 0) {
      setSyncedChangeoverKeys((prev) => {
        const next = { ...prev };
        for (const k of syncedCoKeys) next[k] = true;
        return next;
      });
    }

    const hydrateState = (
      prev: Record<MachineId, HourlyHotEndMachineData>,
      respectLocalEdits: boolean,
    ): Record<MachineId, HourlyHotEndMachineData> => {
      const next = { ...prev } as Record<MachineId, HourlyHotEndMachineData>;
      const focused = opts.skipFocusedLive ? focusedCellRef.current : null;

      // Apply prior-date touched mould baselines (from lookback across all earlier dates) so fresh browsers carry forward seamlessly
      for (const pm of (resp.priorMoulds ?? [])) {
        const mId = pm.machineId as MachineId;
        if (!MACHINES.includes(mId)) continue;
        const machine = next[mId];
        const dStr = pm.date;
        const slotKey = resolveSlotKeyFromParam(pm.hourSlot, machine.changeoverByDate?.[dStr]) ?? pm.hourSlot;
        const prevByDate = machine.byDateHour[dStr] ?? makeHourRowsMap(mId);
        const baseRows = prevByDate[slotKey] ?? makeHourlyRows(mId);
        const nextRows = baseRows.map((r) => {
          if (r.section !== pm.section || r.cavity !== pm.cavity) return r;
          if (respectLocalEdits && r.mouldTouched) return r;
          return {
            ...r,
            mould: pm.mould ?? '',
            mouldTouched: pm.mouldTouched !== false,
            mouldCleared: false,
          };
        });
        next[mId] = {
          ...machine,
          byDateHour: {
            ...machine.byDateHour,
            [dStr]: {
              ...prevByDate,
              [slotKey]: nextRows,
            },
          },
        };
      }

      for (const mId of MACHINES) {
        for (const dStr of targetDates) {
          const mdKey = `${mId}|${dStr}`;
          const mEntries = entriesByMachineDate.get(mdKey) ?? [];
          const mStaff = staffByMachineDate.get(mdKey) ?? [];
          const mCo = changeoverByMachineDate.get(mdKey);
          if (mEntries.length === 0 && mStaff.length === 0 && !mCo) continue;

          const machine = next[mId];
          const prevCo = machine.changeoverByDate?.[dStr];
          const nextCo: HourlyJobChangeover | undefined = mCo
            ? {
                endJobTime: mCo.endJobTime || '',
                newJobBottle: mCo.newJobBottle || '',
                mouldSetNo: mCo.mouldSetNo || '',
                newJobStartTime: mCo.newJobStartTime || '',
                activeJobId: mCo.activeJobId || (mCo.endJobTime && mCo.newJobBottle && mCo.mouldSetNo && mCo.newJobStartTime ? makeJobIdFor(mId, dStr) : ''),
              }
            : prevCo;

          const prevByDate = machine.byDateHour[dStr] ?? makeHourRowsMap(mId);
          const nextByDate: Record<string, HourlyHotEndRow[]> = { ...prevByDate };

          const groupedEntriesBySlot = new Map<string, typeof mEntries>();
          for (const entry of mEntries) {
            const slotKey = resolveSlotKeyFromParam(entry.hourSlot, nextCo) ?? entry.hourSlot;
            const arr = groupedEntriesBySlot.get(slotKey) ?? [];
            arr.push(entry);
            groupedEntriesBySlot.set(slotKey, arr);
          }

          for (const [slotKey, slotEntries] of groupedEntriesBySlot.entries()) {
            const entryByCell = new Map(slotEntries.map((e) => [`${e.section}|${e.cavity}`, e]));
            const baseRows = nextByDate[slotKey] ?? makeHourlyRows(mId);
            nextByDate[slotKey] = baseRows.map((r) => {
              const entry = entryByCell.get(`${r.section}|${r.cavity}`);
              const isFocusedCell = Boolean(
                focused &&
                  focused.date === dStr &&
                  focused.machineId === mId &&
                  focused.hourSlot === slotKey &&
                  focused.section === r.section &&
                  focused.cavity === r.cavity,
              );
              if (isFocusedCell) return r;

              if (respectLocalEdits) {
                const hasLocalEdits =
                  (r.defects && r.defects.length > 0) ||
                  Boolean(r.mouldTouched) ||
                  Boolean(r.weight?.trim()) ||
                  Boolean(r.remark?.trim());
                if (hasLocalEdits) return r;
              }
              if (!entry) return r;
              const serverTouched = Boolean(entry.mouldTouched ?? Boolean(entry.mould));
              return {
                ...r,
                mould: serverTouched ? (entry.mould ?? '') : '',
                mouldTouched: serverTouched,
                mouldCleared: serverTouched ? false : r.mouldCleared,
                weight: entry.weight || r.weight,
                defects: Array.isArray(entry.defects) ? entry.defects : [],
                remark: entry.remark || r.remark,
              };
            });
          }

          const prevStaffByDate = machine.staffByDateShift ?? {};
          const nextDateShifts: Partial<Record<1 | 2 | 3, HourlyShiftStaff>> = {
            ...(prevStaffByDate[dStr] ?? {}),
          };
          for (const sr of mStaff) {
            if (sr.shift !== 1 && sr.shift !== 2 && sr.shift !== 3) continue;
            const shiftNum = sr.shift as 1 | 2 | 3;
            const existingShiftStaff = nextDateShifts[shiftNum] ?? EMPTY_SHIFT_STAFF;
            nextDateShifts[shiftNum] = respectLocalEdits
              ? {
                  productionShiftIncharge: existingShiftStaff.productionShiftIncharge || sr.productionShiftIncharge || '',
                  qaExecutive: existingShiftStaff.qaExecutive || sr.qaExecutive || '',
                  hotEndChecker: existingShiftStaff.hotEndChecker || sr.hotEndChecker || '',
                  machineOperator: existingShiftStaff.machineOperator || sr.machineOperator || '',
                }
              : {
                  productionShiftIncharge: sr.productionShiftIncharge || existingShiftStaff.productionShiftIncharge || '',
                  qaExecutive: sr.qaExecutive || existingShiftStaff.qaExecutive || '',
                  hotEndChecker: sr.hotEndChecker || existingShiftStaff.hotEndChecker || '',
                  machineOperator: sr.machineOperator || existingShiftStaff.machineOperator || '',
                };
          }

          next[mId] = {
            ...machine,
            byDateHour: {
              ...machine.byDateHour,
              [dStr]: nextByDate,
            },
            ...(nextCo
              ? {
                  changeoverByDate: {
                    ...(machine.changeoverByDate ?? {}),
                    [dStr]: nextCo,
                  },
                }
              : {}),
            staffByDateShift: {
              ...prevStaffByDate,
              [dStr]: nextDateShifts,
            },
          };
        }
      }
      return next;
    };

    setCommittedHourlyData((prev) => hydrateState(prev, false));
    setHourlyData((prev) => hydrateState(prev, !opts.skipFocusedLive));
  }, []);

  useEffect(() => {
    const needPrev = !loadedDatesRef.current.has(prevTargetDate);
    const needCurr = !loadedDatesRef.current.has(activeTargetDate);
    if (!needPrev && !needCurr) {
      setHourlyDataLoading(false);
      return;
    }

    const requestDates = [prevTargetDate, activeTargetDate];
    let cancelled = false;

    setHourlyLoadError(null);
    setHourlyDataLoading(true);

    qualityRepository
      .loadHourlyHotEnd(requestDates)
      .then((resp) => {
        if (cancelled || !resp) return;
        mergeHydrateResponse(resp, requestDates, { skipFocusedLive: false });

        if (needPrev) loadedDatesRef.current.add(prevTargetDate);
        if (needCurr) loadedDatesRef.current.add(activeTargetDate);
        setHourlyDataLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        const detail = err instanceof Error ? err.message : 'Failed to load inspection data';
        setHourlyLoadError(detail);
        setHourlyDataLoading(false);
        toast.error(`Failed to load inspection data: ${detail}`, { id: 'hourly-load-error' });
      });

    return () => {
      cancelled = true;
    };
  }, [prevTargetDate, activeTargetDate, hourlyReloadTick, mergeHydrateResponse]);

  const handleRealtimeEvent = useCallback((evt: HourlyHotEndRealtimeEvent) => {
    if (!evt || evt.type !== 'HOURLY_HOTEND_UPDATED') return;
    if (evt.clientId && evt.clientId === clientIdRef.current) return;

    const mId = evt.machineId as MachineId;
    if (!MACHINES.includes(mId)) return;

    const seqKey = `${evt.date}|${mId}|${evt.hourSlot}`;
    const prevSeq = seqByKeyRef.current[seqKey] ?? 0;
    if (evt.seq <= prevSeq) return;
    seqByKeyRef.current[seqKey] = evt.seq;

    if (evt.hourSlot === '__changeover__' && evt.payload?.changeover) {
      const co = evt.payload.changeover;
      const nextCo: HourlyJobChangeover = {
        endJobTime: co.endJobTime || '',
        newJobBottle: co.newJobBottle || '',
        mouldSetNo: co.mouldSetNo || '',
        newJobStartTime: co.newJobStartTime || '',
        activeJobId: co.activeJobId || (co.endJobTime && co.newJobBottle && co.mouldSetNo && co.newJobStartTime ? makeJobIdFor(mId, evt.date) : ''),
      };
      const applyCo = (prev: Record<MachineId, HourlyHotEndMachineData>) => {
        const machine = prev[mId];
        return {
          ...prev,
          [mId]: {
            ...machine,
            changeoverByDate: {
              ...(machine.changeoverByDate ?? {}),
              [evt.date]: nextCo,
            },
          },
        };
      };
      setCommittedHourlyData(applyCo);
      setHourlyData(applyCo);
      setSyncedChangeoverKeys((prev) => ({ ...prev, [`${evt.date}|${mId}`]: true }));
      const alertMsg = `Machine ${mId} • Job Changeover updated just now`;
      setLastUpdatedAlert({
        machineId: mId,
        hourSlot: 'Job Change',
        message: alertMsg,
        timestamp: Date.now(),
      });
      const coHourKey = hhmmToDisplaySlot(nextCo.newJobStartTime) || activeHourlyHour;
      setSyncAlertBanner({
        machineId: mId,
        date: evt.date,
        hourSlot: 'Job Change',
        hourKey: coHourKey,
        message: alertMsg,
      });
      setRegisterRefreshTick((t) => t + 1);
      return;
    }

    const incomingRows = evt.payload?.rows ?? [];
    const incomingStaff = evt.payload?.staff;
    const incomingShift = evt.payload?.shift;

    const applySlotUpdate = (
      prev: Record<MachineId, HourlyHotEndMachineData>,
      respectFocusedCell: boolean,
    ): Record<MachineId, HourlyHotEndMachineData> => {
      const machine = prev[mId];
      const co = machine.changeoverByDate?.[evt.date];
      const slotKey = resolveSlotKeyFromParam(evt.hourSlot, co) ?? evt.hourSlot;
      const prevByDate = machine.byDateHour[evt.date] ?? makeHourRowsMap(mId);
      const baseRows = prevByDate[slotKey] ?? makeHourlyRows(mId);
      const incomingMap = new Map(incomingRows.map((r) => [`${r.section}|${r.cavity}`, r]));
      const focused = respectFocusedCell ? focusedCellRef.current : null;

      const mergedRows = baseRows.map((r) => {
        const remote = incomingMap.get(`${r.section}|${r.cavity}`);
        const isFocused = Boolean(
          focused &&
            focused.date === evt.date &&
            focused.machineId === mId &&
            focused.hourSlot === slotKey &&
            focused.section === r.section &&
            focused.cavity === r.cavity,
        );
        if (isFocused) {
          if (!remote) return r;
          const remoteTouched = Boolean(remote.mouldTouched ?? Boolean(remote.mould));
          return {
            ...r,
            mould: focused!.field === 'mould' ? r.mould : (remoteTouched ? (remote.mould ?? '') : ''),
            mouldTouched: focused!.field === 'mould' ? r.mouldTouched : remoteTouched,
            mouldCleared: focused!.field === 'mould' ? r.mouldCleared : false,
            weight: focused!.field === 'weight' ? r.weight : (remote.weight ?? ''),
            defects: focused!.field === 'defects' ? r.defects : (Array.isArray(remote.defects) ? remote.defects : []),
            remark: focused!.field === 'remark' ? r.remark : (remote.remark ?? ''),
          };
        }
        if (!remote) {
          return {
            ...r,
            mould: '',
            mouldTouched: false,
            mouldCleared: false,
            weight: '',
            defects: [],
            remark: '',
          };
        }
        const remoteTouched = Boolean(remote.mouldTouched ?? Boolean(remote.mould));
        return {
          ...r,
          mould: remoteTouched ? (remote.mould ?? '') : '',
          mouldTouched: remoteTouched,
          mouldCleared: false,
          weight: remote.weight ?? '',
          defects: Array.isArray(remote.defects) ? remote.defects : [],
          remark: remote.remark ?? '',
        };
      });

      let nextStaffByDateShift = machine.staffByDateShift ?? {};
      if (incomingStaff && (incomingShift === 1 || incomingShift === 2 || incomingShift === 3)) {
        const prevDateShifts = nextStaffByDateShift[evt.date] ?? {};
        const prevS = prevDateShifts[incomingShift] ?? EMPTY_SHIFT_STAFF;
        nextStaffByDateShift = {
          ...nextStaffByDateShift,
          [evt.date]: {
            ...prevDateShifts,
            [incomingShift]: {
              productionShiftIncharge: incomingStaff.productionShiftIncharge ?? prevS.productionShiftIncharge ?? '',
              qaExecutive: incomingStaff.qaExecutive ?? prevS.qaExecutive ?? '',
              hotEndChecker: incomingStaff.hotEndChecker ?? prevS.hotEndChecker ?? '',
              machineOperator: incomingStaff.machineOperator ?? prevS.machineOperator ?? '',
            },
          },
        };
      }

      return {
        ...prev,
        [mId]: {
          ...machine,
          byDateHour: {
            ...machine.byDateHour,
            [evt.date]: {
              ...prevByDate,
              [slotKey]: mergedRows,
            },
          },
          staffByDateShift: nextStaffByDateShift,
        },
      };
    };

    setCommittedHourlyData((prev) => applySlotUpdate(prev, false));
    setHourlyData((prev) => applySlotUpdate(prev, true));

    const resolvedHourKey = resolveSlotKeyFromParam(evt.hourSlot) ?? evt.hourSlot;
    const changedMap = evt.payload?.changedKeys ?? {};
    const changedSummaryParts: string[] = [];
    for (const ck of Object.keys(changedMap)) {
      if (!changedMap[ck]) continue;
      const [secStr, cavStr] = ck.split('-');
      const matched = incomingRows.find((r) => String(r.section) === secStr && r.cavity === cavStr);
      const valLabel = matched?.mould ? matched.mould : 'cleared';
      changedSummaryParts.push(`${ck}: ${valLabel}`);
    }
    const mouldDeltaSuffix = changedSummaryParts.length > 0
      ? ` (Mould ${changedSummaryParts.slice(0, 3).join(', ')}${changedSummaryParts.length > 3 ? ` +${changedSummaryParts.length - 3}` : ''})`
      : '';
    const toastMsg = `Machine ${mId} • ${evt.hourSlot} updated just now${mouldDeltaSuffix}`;
    setLastUpdatedAlert({
      machineId: mId,
      hourSlot: evt.hourSlot,
      message: toastMsg,
      timestamp: Date.now(),
    });
    setSyncAlertBanner({
      machineId: mId,
      date: evt.date,
      hourSlot: evt.hourSlot,
      hourKey: resolvedHourKey,
      message: toastMsg,
    });
    setRegisterRefreshTick((t) => t + 1);
  }, [activeHourlyHour]);

  // Real-time SSE subscription for [prevTargetDate, activeTargetDate] + throttled wake-up fallback sync (15s)
  useEffect(() => {
    const subDates = [prevTargetDate, activeTargetDate];
    const unsubscribe = qualityRepository.subscribeHourlyHotEnd(subDates, handleRealtimeEvent, {
      onStatusChange: setRealtimeConnected,
    });

    const triggerFallbackSync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const nowMs = Date.now();
      if (nowMs - lastFallbackSyncRef.current < 15000) return;
      lastFallbackSyncRef.current = nowMs;
      qualityRepository
        .loadHourlyHotEnd(subDates)
        .then((resp) => {
          mergeHydrateResponse(resp, subDates, { skipFocusedLive: true });
        })
        .catch(() => {});
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerFallbackSync();
    };
    window.addEventListener('focus', triggerFallbackSync);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsubscribe();
      window.removeEventListener('focus', triggerFallbackSync);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [prevTargetDate, activeTargetDate, handleRealtimeEvent, mergeHydrateResponse]);

  const refreshInspectionViews = useCallback(async (opts: { showFeedback?: boolean } = {}) => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    if (opts.showFeedback) setManualRefreshing(true);

    const registerDateNorm = normalizeDateKey(currentMachineData.date);
    const machineDateNorm = normalizeDateKey(effectiveMachineViewDate);
    const datesToFetch = Array.from(
      new Set([
        prevTargetDate,
        activeTargetDate,
        addDaysKey(machineDateNorm, -1),
        machineDateNorm,
        addDaysKey(registerDateNorm, -1),
        registerDateNorm,
      ]),
    );

    try {
      const resp = await qualityRepository.loadHourlyHotEnd(datesToFetch);
      mergeHydrateResponse(resp, datesToFetch, { skipFocusedLive: true });
      setRegisterRefreshTick((t) => t + 1);
      const now = new Date();
      setLastSyncedTimeLabel(
        `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`,
      );
      if (opts.showFeedback) {
        toast.success('Machine View & Inspection Register refreshed', { id: 'manual-sync-refresh' });
      }
    } catch (err) {
      if (opts.showFeedback) {
        const detail = err instanceof Error ? err.message : 'Refresh failed';
        toast.error(`Refresh failed: ${detail}`, { id: 'manual-sync-refresh' });
      }
    } finally {
      refreshInFlightRef.current = false;
      if (opts.showFeedback) setManualRefreshing(false);
    }
  }, [
    prevTargetDate,
    activeTargetDate,
    effectiveMachineViewDate,
    currentMachineData.date,
    mergeHydrateResponse,
  ]);

  // Automatic frontend refresh every 60 seconds for Machine View & Hot End Inspection Register
  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshInspectionViews({ showFeedback: false });
    }, 60000);
    return () => window.clearInterval(intervalId);
  }, [refreshInspectionViews]);

  const setDateField = (value: string) => {
    setRegisterDateTouched(true);
    setFormData((prev) => ({
      ...prev,
      [activeMachine]: { ...prev[activeMachine], date: value },
    }));
    // keep hourly source-of-truth date aligned for same machine
    setHourlyData((prev) => ({ ...prev, [activeMachine]: { ...prev[activeMachine], date: value } }));
    setCommittedHourlyData((prev) => ({ ...prev, [activeMachine]: { ...prev[activeMachine], date: value } }));
    setMachineViewDate((d) => (machineViewDateTouched ? d : (value || d)));
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleMouldCheckChange = useCallback((shiftIndex: number, rowKey: string, key: string, value: string) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, si) => {
        if (si !== shiftIndex) return shift;
        const rows = shift.rows.map((r) => {
          if (r.kind !== 'mould' || r.key !== rowKey) return r;
          return { ...r, checks: { ...r.checks, [key]: value } };
        });
        return { ...shift, rows };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  }, [activeMachine]);

  const handleMouldFieldChange = useCallback((
    shiftIndex: number,
    rowKey: string,
    field: 'eff' | 'weightF' | 'weightR' | 'remark',
    value: string,
  ) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, si) => {
        if (si !== shiftIndex) return shift;
        const rows = shift.rows.map((r) => {
          if (r.kind !== 'mould' || r.key !== rowKey) return r;
          return { ...r, [field]: value } as MouldRowData;
        });
        return { ...shift, rows };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  }, [activeMachine]);

  const handleHourChange = useCallback((
    shiftIndex: number,
    rowKey: string,
    field: 'checks' | 'eff' | 'weightF' | 'weightR' | 'remark',
    value: string,
    checkKey?: string,
  ) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, si) => {
        if (si !== shiftIndex) return shift;
        const rows = shift.rows.map((r) => {
          if (r.kind !== 'hour' || r.key !== rowKey) return r;
          if (field === 'checks' && checkKey) {
            return { ...r, values: { ...r.values, checks: { ...r.values.checks, [checkKey]: value } } };
          }
          if (field === 'eff') return { ...r, values: { ...r.values, eff: value } };
          if (field === 'weightF') return { ...r, values: { ...r.values, weightF: value } };
          if (field === 'weightR') return { ...r, values: { ...r.values, weightR: value } };
          return { ...r, values: { ...r.values, remark: value } };
        });
        return { ...shift, rows };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  }, [activeMachine]);

  const handleSave = () => {
    setSaveStatus({ kind: 'draft', message: `Saved for Machine ${activeMachine} (local session).` });
  };

  // --- Hourly Hotend Inspection Report handlers (source of truth) ---
  const currentHourlyDate = normalizeDateKey(currentHourlyData.date);
  const dateKey = currentHourlyDate;
  const EMPTY_CHANGEOVER: HourlyJobChangeover = { endJobTime: '', newJobBottle: '', mouldSetNo: '', newJobStartTime: '', activeJobId: '' };
  const EMPTY_SHIFT_STAFF: HourlyShiftStaff = {
    productionShiftIncharge: '',
    qaExecutive: '',
    hotEndChecker: '',
    machineOperator: '',
  };
  const currentChangeover = currentHourlyData.changeoverByDate?.[dateKey] ?? EMPTY_CHANGEOVER;
  const machineMacId = `MAC-${String(activeHourlyMachine).padStart(2, '0')}`;
  const hourlyBottleOptions = (() => {
    const list = ((erp as any).getBottlesForMachine?.(machineMacId) ?? (erp as any).bottlesByMachine?.[machineMacId] ?? []) as Array<{ id: string; name: string }>;
    const seen = new Set<string>();
    return list.filter((b) => {
      const id = String((b as any).id ?? '').trim();
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  })();

  const staffOptionsByRole = useMemo(() => {
    const erpExtraEmployees = (
      ((erp as any).employees ?? (erp as any).staff ?? []) as Array<{
        employee_name?: string;
        name?: string;
        roles?: string[];
        role?: string;
      }>
    );
    const normalizedEmployees: Array<{ name: string; roles: string[] }> = [];
    const seenAll = new Set<string>();

    const addEntry = (rawName: unknown, rawRoles: string[] = []) => {
      const name = String(rawName ?? '').trim();
      if (!name) return;
      const key = name.toLowerCase();
      const existing = normalizedEmployees.find((e) => e.name.toLowerCase() === key);
      if (existing) {
        for (const r of rawRoles) {
          const ru = r.trim().toUpperCase();
          if (ru && !existing.roles.includes(ru)) existing.roles.push(ru);
        }
        return;
      }
      seenAll.add(key);
      normalizedEmployees.push({
        name,
        roles: rawRoles.map((r) => String(r ?? '').trim().toUpperCase()).filter(Boolean),
      });
    };

    for (const emp of dbEmployees) {
      addEntry(emp.employee_name, emp.roles ?? []);
    }
    for (const emp of erpExtraEmployees) {
      const r = Array.isArray(emp.roles) ? emp.roles : (emp.role ? [emp.role] : []);
      addEntry(emp.employee_name ?? emp.name, r);
    }
    for (const sName of shiftStaffPool) {
      addEntry(sName, []);
    }
    if (erp.user?.name) {
      const userRole = erp.user.role ? [String(erp.user.role)] : [];
      addEntry(erp.user.name, userRole);
    }

    const allSorted = normalizedEmployees.map((e) => e.name).sort((a, b) => a.localeCompare(b));

    const buildForRole = (matchers: RegExp[]) => {
      const matchedSet = new Set<string>();
      for (const emp of normalizedEmployees) {
        if (emp.roles.some((r) => matchers.some((rx) => rx.test(r)))) {
          matchedSet.add(emp.name);
        }
      }
      const roleMatched = Array.from(matchedSet).sort((a, b) => a.localeCompare(b));
      const otherStaff = allSorted.filter((n) => !matchedSet.has(n));
      return { roleMatched, otherStaff, allStaff: allSorted };
    };

    return {
      productionShiftIncharge: buildForRole([/INCHARGE/i, /SUPERVISOR/i, /SHIFT_INCHARGE/i, /PRODUCTION/i]),
      qaExecutive: buildForRole([/QA_EXECUTIVE/i, /QA/i, /EXECUTIVE/i]),
      hotEndChecker: buildForRole([/HOT_END_CHECKER/i, /CHECKER/i]),
      machineOperator: buildForRole([/MACHINE_OPERATOR/i, /OPERATOR/i]),
    };
  }, [dbEmployees, erp, shiftStaffPool]);

  const makeJobIdFor = (machineId: MachineId, d: string): string => {
    const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return '';
    return `V${machineId}-${m[3]}${m[2]}${m[1]}`;
  };

  const hhmmToDisplaySlot = (hhmm: string): string | null => {
    const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = Math.max(0, Math.min(23, parseInt(m[1], 10)));
    const mm = Math.max(0, Math.min(59, parseInt(m[2], 10)));
    const suffix = hh >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${suffix}`;
  };

  const slotCycleMinutes = (slot: string): number => {
    const base = HOUR_SLOT_TO_24H[slot];
    if (base) {
      const [hh, mm] = base.split(':').map((v) => parseInt(v, 10));
      return (((hh * 60 + mm) - 420) + 1440) % 1440; // 7:00 AM = 0
    }
    const mmatch = String(slot || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (mmatch) {
      let hh = parseInt(mmatch[1], 10) % 12;
      if (mmatch[3].toUpperCase() === 'PM') hh += 12;
      const mmn = parseInt(mmatch[2], 10);
      return (((hh * 60 + mmn) - 420) + 1440) % 1440;
    }
    return Number.MAX_SAFE_INTEGER;
  };

  const getChangeoverSplitSlots = (co: HourlyJobChangeover | undefined): string[] =>
    getSplitSlotInfos(co).map((s) => s.key);

  const buildTimelineSlots = (co: HourlyJobChangeover | undefined): HourlyTimelineItem[] =>
    buildHourlyTimelineItems(co);

  const isSlotBeforeEnd = (slot: string, endTime: string): boolean => {
    const endDisp = hhmmToDisplaySlot(endTime);
    if (!endDisp) return false;
    return slotCycleMinutes(slot) < slotCycleMinutes(endDisp);
  };

  const getEffectiveProductForHour = (baseName: string, machineId: MachineId, dKey: string, slot: string): string => {
    const baseSlot = cycleMinuteToBaseSlot(slotCycleMinutes(slot));
    const base24 = baseSlot ? HOUR_SLOT_TO_24H[baseSlot] : undefined;
    const slotBaseName = resolveBottleName((base24 && hourlyProductByHour[base24]) || baseName);

    const md = hourlyData[machineId];
    const co = md?.changeoverByDate?.[dKey];
    const isComplete = getMissingChangeoverFields(co).length === 0;
    if (!isComplete || !co?.newJobBottle) {
      return slotBaseName;
    }
    const newJobBottleName = resolveBottleName(co.newJobBottle);
    const endDisp = hhmmToDisplaySlot(co.endJobTime);
    const startDisp = hhmmToDisplaySlot(co.newJobStartTime);
    const slotMin = slotCycleMinutes(slot);
    if (startDisp && slotMin >= slotCycleMinutes(startDisp)) {
      return newJobBottleName;
    }
    if (endDisp && slotMin > slotCycleMinutes(endDisp)) {
      return newJobBottleName;
    }
    return slotBaseName;
  };

  // Sync mould clearing on changeover:
  // - Job-end slot (e.g. 1-1:30 PM) MUST NOT be cleared; it carries forward moulds from prior hours and stays editable.
  // - New-job start slot (e.g. 1:50-2 PM) blocks carry-forward from the old job (mouldCleared: true on untouched cells).
  // - Subsequent slots (> startMin) stay mouldCleared: false so newly entered moulds in 1:50-2 PM carry forward!
  const syncChangeoverMouldBoundaries = (
    prev: Record<MachineId, HourlyHotEndMachineData>,
    machineId: MachineId,
    dk: string,
    prevCo: HourlyJobChangeover,
    nextCo: HourlyJobChangeover,
  ): Record<MachineId, HourlyHotEndMachineData> => {
    const machine = prev[machineId];
    const byDate = { ...(machine.byDateHour[dk] ?? {}) };
    const endSlot = hhmmToDisplaySlot(nextCo.endJobTime);
    const startSlot = hhmmToDisplaySlot(nextCo.newJobStartTime);
    const prevStartSlot = hhmmToDisplaySlot(prevCo.newJobStartTime);

    if (endSlot) {
      const endRows = byDate[endSlot] ?? makeHourlyRows(machineId);
      byDate[endSlot] = endRows.map((r) => (r.mouldCleared ? { ...r, mouldCleared: false } : r));
    }

    if (startSlot) {
      const startMin = slotCycleMinutes(startSlot);
      const startChanged = startSlot !== prevStartSlot;
      const startRows = byDate[startSlot] ?? makeHourlyRows(machineId);
      byDate[startSlot] = startRows.map((r) => {
        if (r.mouldTouched && !startChanged) return r;
        if (startChanged) return { ...r, mould: '', mouldTouched: false, mouldCleared: true };
        return { ...r, mould: '', mouldTouched: false, mouldCleared: true };
      });

      const allKeys = new Set<string>([...HOURLY_TIME_SLOTS as unknown as string[], ...Object.keys(byDate)]);
      for (const slotKey of Array.from(allKeys)) {
        if (slotKey === startSlot || slotKey === endSlot) continue;
        if (slotCycleMinutes(slotKey) <= startMin) continue;
        const rows = byDate[slotKey];
        if (!rows) continue;
        byDate[slotKey] = rows.map((r) => (r.mouldTouched ? r : { ...r, mould: '', mouldCleared: false }));
      }
    } else if (!endSlot) {
      // Both endJobTime and newJobStartTime cleared: remove stale mouldCleared blockers on untouched cells
      for (const slotKey of Object.keys(byDate)) {
        const rows = byDate[slotKey];
        if (!rows) continue;
        byDate[slotKey] = rows.map((r) => (r.mouldCleared && !r.mouldTouched ? { ...r, mouldCleared: false } : r));
      }
    }

    return { ...prev, [machineId]: { ...machine, byDateHour: { ...machine.byDateHour, [dk]: byDate } } };
  };

  const ensureSplitSlotRow = (
    prev: Record<MachineId, HourlyHotEndMachineData>,
    machineId: MachineId,
    dk: string,
    hhmm: string,
  ): Record<MachineId, HourlyHotEndMachineData> => {
    const slot = hhmmToDisplaySlot(hhmm);
    if (!slot) return prev;
    const machine = prev[machineId];
    const byDate = { ...(machine.byDateHour[dk] ?? {}) };
    if (!byDate[slot]) byDate[slot] = makeHourlyRows(machineId);
    return { ...prev, [machineId]: { ...machine, byDateHour: { ...machine.byDateHour, [dk]: byDate } } };
  };

  const allTimelineItems = buildTimelineSlots(currentChangeover);
  const slotTimelineItems = allTimelineItems.filter((i): i is Extract<HourlyTimelineItem, { kind: 'slot' }> => i.kind === 'slot');
  const changeoverGapInfo = getChangeoverGapInfo(currentChangeover);
  const missingChangeoverFields = getMissingChangeoverFields(currentChangeover);
  const hasAnyChangeoverField = Boolean(
    String(currentChangeover.endJobTime || '').trim() ||
    String(currentChangeover.newJobBottle || '').trim() ||
    String(currentChangeover.mouldSetNo || '').trim() ||
    String(currentChangeover.newJobStartTime || '').trim(),
  );
  const changeoverTimeOrderInvalid = Boolean(
    currentChangeover.endJobTime &&
    currentChangeover.newJobStartTime &&
    !changeoverGapInfo,
  );
  const showChangeoverValidation =
    (hasAnyChangeoverField && missingChangeoverFields.length > 0) ||
    (changeoverValidationAttempted && missingChangeoverFields.length > 0) ||
    changeoverTimeOrderInvalid;
  const changeoverValidationMessage = missingChangeoverFields.length > 0
    ? `Required field${missingChangeoverFields.length > 1 ? 's' : ''} missing: ${missingChangeoverFields.join(', ')}`
    : (changeoverTimeOrderInvalid ? 'Start Time must be after End Job time.' : '');

  const effectiveHourlyHour = slotTimelineItems.some((i) => i.key === activeHourlyHour)
    ? activeHourlyHour
    : (slotTimelineItems.find((i) => {
        const b = cycleMinuteToBaseSlot(slotCycleMinutes(i.key));
        const targetB = cycleMinuteToBaseSlot(slotCycleMinutes(activeHourlyHour));
        return b && targetB && b === targetB;
      })?.key ?? slotTimelineItems[0]?.key ?? activeHourlyHour);

  const shiftForCycleMin = (min: number): 1 | 2 | 3 => (min < 480 ? 1 : min < 960 ? 2 : 3);
  const activeHourlyShift: 1 | 2 | 3 = shiftForCycleMin(slotCycleMinutes(effectiveHourlyHour));
  const currentTimelineItems = allTimelineItems.filter(
    (item) => shiftForCycleMin(item.cycleMin) === activeHourlyShift,
  );

  const displayHourlyProductName = getEffectiveProductForHour(hourlyProductName, activeHourlyMachine, dateKey, effectiveHourlyHour);
  const currentHourlyRows = getHourlyRowsFor(currentHourlyData, activeHourlyMachine, dateKey, effectiveHourlyHour);
  const currentShiftStaff: HourlyShiftStaff = currentHourlyData.staffByDateShift?.[dateKey]?.[activeHourlyShift] ?? EMPTY_SHIFT_STAFF;

  const updateHourlyShiftStaff = (patch: Partial<HourlyShiftStaff>) => {
    liveEditVersionRef.current += 1;
    const dk = normalizeDateKey(currentHourlyData.date);
    setHourlyData((prev) => {
      const machine = prev[activeHourlyMachine];
      const byDateStaff = machine.staffByDateShift ?? {};
      const dateShifts = byDateStaff[dk] ?? {};
      const prevShiftStaff = dateShifts[activeHourlyShift] ?? EMPTY_SHIFT_STAFF;
      return {
        ...prev,
        [activeHourlyMachine]: {
          ...machine,
          staffByDateShift: {
            ...byDateStaff,
            [dk]: {
              ...dateShifts,
              [activeHourlyShift]: { ...prevShiftStaff, ...patch },
            },
          },
        },
      };
    });
    setHourlySaveStatus({ kind: 'idle', message: '' });
  };

  const notifyIncompleteChangeover = (missing: string[], timeOrderBad = false) => {
    const msg = missing.length > 0
      ? `Job Changeover incomplete. Please fill: ${missing.join(', ')}.`
      : 'Job Changeover invalid: Start Time must be after End Job time.';
    if (!timeOrderBad && missing.length === 0) return;
    toast.error(msg, { id: 'job-changeover-validation' });
    setHourlySaveStatus({ kind: 'error', message: msg });
  };

  const updateHourlyChangeover = (patch: Partial<HourlyJobChangeover>, opts?: { notifyIfIncomplete?: boolean }) => {
    liveEditVersionRef.current += 1;
    const dk = normalizeDateKey(currentHourlyData.date);
    let nextActiveHour: string | null = null;
    let computedNextCo: HourlyJobChangeover = { ...currentChangeover, ...patch };
    const missingAfter = getMissingChangeoverFields(computedNextCo);
    computedNextCo.activeJobId = missingAfter.length === 0 ? makeJobIdFor(activeHourlyMachine, dk) : '';

    setSyncedChangeoverKeys((prev) => {
      const k = `${dk}|${activeHourlyMachine}`;
      if (!prev[k]) return prev;
      const copy = { ...prev };
      delete copy[k];
      return copy;
    });

    setHourlyData((prev) => {
      const machine = prev[activeHourlyMachine];
      const prevCo = machine.changeoverByDate?.[dk] ?? EMPTY_CHANGEOVER;
      let nextCo: HourlyJobChangeover = { ...prevCo, ...patch };
      const missing = getMissingChangeoverFields(nextCo);
      nextCo.activeJobId = missing.length === 0 ? makeJobIdFor(activeHourlyMachine, dk) : '';

      let next: Record<MachineId, HourlyHotEndMachineData> = {
        ...prev,
        [activeHourlyMachine]: {
          ...machine,
          changeoverByDate: { ...(machine.changeoverByDate ?? {}), [dk]: nextCo },
        },
      };

      if (patch.endJobTime !== undefined) {
        const endVal = String(patch.endJobTime || '');
        if (endVal) {
          next = ensureSplitSlotRow(next, activeHourlyMachine, dk, endVal);
          nextActiveHour = hhmmToDisplaySlot(endVal);
        }
      }
      if (patch.newJobStartTime !== undefined) {
        const startVal = String(patch.newJobStartTime || '');
        if (startVal) {
          next = ensureSplitSlotRow(next, activeHourlyMachine, dk, startVal);
          nextActiveHour = hhmmToDisplaySlot(startVal);
        }
      }
      next = syncChangeoverMouldBoundaries(next, activeHourlyMachine, dk, prevCo, nextCo);
      return next;
    });
    if (nextActiveHour) {
      setActiveHourlyHour(nextActiveHour);
      setMachineViewHour(nextActiveHour);
      setHourTouched(true);
    }

    const anyAfter = Boolean(
      String(computedNextCo.endJobTime || '').trim() ||
      String(computedNextCo.newJobBottle || '').trim() ||
      String(computedNextCo.mouldSetNo || '').trim() ||
      String(computedNextCo.newJobStartTime || '').trim(),
    );
    const gapAfter = getChangeoverGapInfo(computedNextCo);
    const timeBad = Boolean(computedNextCo.endJobTime && computedNextCo.newJobStartTime && !gapAfter);
    if (missingAfter.length === 0 && !timeBad) {
      setChangeoverValidationAttempted(false);
      toast.dismiss('job-changeover-validation');
      setHourlySaveStatus({ kind: 'idle', message: '' });
    } else if (opts?.notifyIfIncomplete && anyAfter) {
      setChangeoverValidationAttempted(true);
      notifyIncompleteChangeover(missingAfter, timeBad);
    } else {
      setHourlySaveStatus({ kind: 'idle', message: '' });
    }
  };

  const handleApplyJobChange = async () => {
    const missing = getMissingChangeoverFields(currentChangeover);
    const timeBad = Boolean(currentChangeover.endJobTime && currentChangeover.newJobStartTime && !changeoverGapInfo);
    if (missing.length > 0 || timeBad) {
      setChangeoverValidationAttempted(true);
      notifyIncompleteChangeover(missing, timeBad);
      return;
    }
    setChangeoverValidationAttempted(false);
    toast.dismiss('job-changeover-validation');
    const startSlot = hhmmToDisplaySlot(currentChangeover.newJobStartTime);
    if (startSlot) {
      setActiveHourlyHour(startSlot);
      setMachineViewHour(startSlot);
      setHourTouched(true);
    }

    const notifyMachine = activeHourlyMachine;
    const notifyDate = normalizeDateKey(currentHourlyData.date);
    const notifyShift = startSlot ? shiftForCycleMin(slotCycleMinutes(startSlot)) : activeHourlyShift;
    const savedCoSnapshot: HourlyJobChangeover = {
      ...currentChangeover,
      newJobBottle: currentChangeover.newJobBottle.trim(),
      mouldSetNo: currentChangeover.mouldSetNo.trim(),
      activeJobId: currentChangeover.activeJobId || makeJobIdFor(notifyMachine, notifyDate),
    };

    try {
      const coResp = await qualityRepository.saveHourlyChangeover({
        machineId: notifyMachine,
        date: notifyDate,
        shift: notifyShift,
        product: (displayHourlyProductName || '').trim() || undefined,
        endJobTime: savedCoSnapshot.endJobTime,
        newJobBottle: savedCoSnapshot.newJobBottle,
        mouldSetNo: savedCoSnapshot.mouldSetNo,
        newJobStartTime: savedCoSnapshot.newJobStartTime,
        activeJobId: savedCoSnapshot.activeJobId,
        clientId: clientIdRef.current,
      });

      const seqKey = `${coResp.date}|${coResp.machineId}|__changeover__`;
      seqByKeyRef.current[seqKey] = Math.max(seqByKeyRef.current[seqKey] ?? 0, coResp.seq);

      const commitCo = (prev: Record<MachineId, HourlyHotEndMachineData>) => ({
        ...prev,
        [notifyMachine]: {
          ...prev[notifyMachine],
          changeoverByDate: {
            ...(prev[notifyMachine].changeoverByDate ?? {}),
            [notifyDate]: savedCoSnapshot,
          },
        },
      });
      setCommittedHourlyData(commitCo);
      setHourlyData(commitCo);
      setSyncedChangeoverKeys((prev) => ({ ...prev, [`${notifyDate}|${notifyMachine}`]: true }));

      const msg = `Job changeover synced for Machine ${notifyMachine} (${changeoverGapInfo?.durationLabel ?? '20 Mins'} gap · Mould Set ${savedCoSnapshot.mouldSetNo}).`;
      toast.success(msg, { id: 'job-changeover-validation' });
      setHourlySaveStatus({ kind: 'submitted', message: msg });
      setLastUpdatedAlert({
        machineId: notifyMachine,
        hourSlot: 'Job Change',
        message: msg,
        timestamp: Date.now(),
      });
      setSyncAlertBanner({
        machineId: notifyMachine,
        date: notifyDate,
        hourSlot: 'Job Change',
        hourKey: startSlot ?? effectiveHourlyHour,
        message: `Mould Set ${savedCoSnapshot.mouldSetNo} · ${savedCoSnapshot.newJobBottle}`,
      });
      setRegisterRefreshTick((t) => t + 1);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Failed to persist job changeover';
      const fallbackMsg = `Job changeover applied locally (not synced: ${detail}).`;
      toast.error(fallbackMsg, { id: 'job-changeover-validation' });
      setHourlySaveStatus({ kind: 'error', message: fallbackMsg });
    }
  };

  const handleClearJobChange = () => {
    setChangeoverValidationAttempted(false);
    toast.dismiss('job-changeover-validation');
    updateHourlyChangeover(EMPTY_CHANGEOVER);
  };

  const setHourlyDate = (value: string) => {
    const cleanDate = normalizeDateKey(value);
    setHourlyDateTouched(true);
    setHourlyData((prev) => {
      const machine = prev[activeHourlyMachine];
      return {
        ...prev,
        [activeHourlyMachine]: {
          ...machine,
          date: cleanDate,
        },
      };
    });
    // keep register date aligned for same machine
    setFormData((prev) => ({ ...prev, [activeHourlyMachine]: { ...prev[activeHourlyMachine], date: cleanDate } }));
    setCommittedHourlyData((prev) => ({ ...prev, [activeHourlyMachine]: { ...prev[activeHourlyMachine], date: cleanDate } }));
    setHourlySaveStatus({ kind: 'idle', message: '' });
    setMachineViewDate((d) => (machineViewDateTouched ? d : cleanDate));
  };

  const handleHourlyCellFocus = useCallback(
    (section: number, cavity: string, field: 'mould' | 'weight' | 'remark' | 'defects') => {
      focusedCellRef.current = {
        date: dateKey,
        machineId: activeHourlyMachine,
        hourSlot: effectiveHourlyHour,
        section,
        cavity,
        field,
      };
    },
    [dateKey, activeHourlyMachine, effectiveHourlyHour],
  );

  const handleHourlyCellBlur = useCallback(() => {
    focusedCellRef.current = null;
  }, []);

  const updateHourlyRow = useCallback((rowIndex: number, field: 'mould' | 'weight' | 'remark', value: string) => {
    liveEditVersionRef.current += 1;
    setHourlyData((prev) => {
      const { machine, byDate, hourRows } = ensureHourlySlot(prev, activeHourlyMachine, dateKey, effectiveHourlyHour);
      const nextRows = hourRows.map((r, i) => {
        if (i !== rowIndex) return r;
        if (field === 'mould') return { ...r, mould: value, mouldTouched: true, mouldCleared: false };
        return { ...r, [field]: value } as HourlyHotEndRow;
      });
      return {
        ...prev,
        [activeHourlyMachine]: {
          ...machine,
          byDateHour: { ...machine.byDateHour, [dateKey]: { ...byDate, [effectiveHourlyHour]: nextRows } },
        },
      };
    });
    setHourlySaveStatus({ kind: 'idle', message: '' });
  }, [activeHourlyMachine, dateKey, effectiveHourlyHour]);

  const updateHourlyRowDefects = useCallback((rowIndex: number, defects: string[]) => {
    liveEditVersionRef.current += 1;
    setHourlyData((prev) => {
      const { machine, byDate, hourRows } = ensureHourlySlot(prev, activeHourlyMachine, dateKey, effectiveHourlyHour);
      const nextRows = hourRows.map((r, i) => (i === rowIndex ? { ...r, defects } : r));
      return {
        ...prev,
        [activeHourlyMachine]: {
          ...machine,
          byDateHour: { ...machine.byDateHour, [dateKey]: { ...byDate, [effectiveHourlyHour]: nextRows } },
        },
      };
    });
    setHourlySaveStatus({ kind: 'idle', message: '' });
  }, [activeHourlyMachine, dateKey, effectiveHourlyHour]);

  const getActiveEffectiveMould = useCallback(
    (section: number, cavity: string) =>
      getEffectiveMouldInfoFor(activeHourlyMachine, dateKey, effectiveHourlyHour, section, cavity),
    [getEffectiveMouldInfoFor, activeHourlyMachine, dateKey, effectiveHourlyHour],
  );

  const setHourlyDefectsFor = useCallback((machineId: MachineId, date: string, hour24: string, section: number, cavity: string, defects: string[]) => {
    const slot = registerHourToSlot(hour24);
    if (!slot) return;
    const dk = normalizeDateKey(date);
    const applyUpdate = (prev: Record<MachineId, HourlyHotEndMachineData>) => {
      const { machine, byDate, hourRows } = ensureHourlySlot(prev, machineId, dk, slot);
      const nextRows = hourRows.map((r) => (r.section === section && r.cavity === cavity ? { ...r, defects } : r));
      return {
        ...prev,
        [machineId]: {
          ...machine,
          date: machine.date || date,
          byDateHour: { ...machine.byDateHour, [dk]: { ...byDate, [slot]: nextRows } },
        },
      };
    };
    setHourlyData(applyUpdate);
    setCommittedHourlyData(applyUpdate);
  }, []);

  const getRegisterHourlyDefects = useCallback(
    (hour24: string, section: number, cavity: string) =>
      getHourlyDefectsFor(activeMachine, currentMachineData.date, hour24, section, cavity),
    [getHourlyDefectsFor, activeMachine, currentMachineData.date],
  );

  const setRegisterHourlyDefects = useCallback(
    (hour24: string, section: number, cavity: string, defects: string[]) =>
      setHourlyDefectsFor(activeMachine, currentMachineData.date, hour24, section, cavity, defects),
    [setHourlyDefectsFor, activeMachine, currentMachineData.date],
  );

  const isHourlyDirty = useMemo(() => {
    const dk = normalizeDateKey(currentHourlyData.date);
    const normalizeRow = (r: HourlyHotEndRow) => ({
      section: r.section,
      cavity: r.cavity,
      mould: (r.mould ?? '').trim(),
      touched: Boolean(r.mouldTouched),
      cleared: Boolean(r.mouldCleared),
      weight: (r.weight ?? '').trim(),
      defects: [...(r.defects ?? [])].map((d) => d.trim()).filter(Boolean).join('|'),
      remark: (r.remark ?? '').trim(),
    });
    const liveRows = (currentHourlyData.byDateHour?.[dk]?.[effectiveHourlyHour] ?? makeHourlyRows(activeHourlyMachine)).map(normalizeRow);
    const savedRows = (committedHourlyData[activeHourlyMachine]?.byDateHour?.[dk]?.[effectiveHourlyHour] ?? makeHourlyRows(activeHourlyMachine)).map(normalizeRow);
    if (JSON.stringify(liveRows) !== JSON.stringify(savedRows)) return true;

    const liveStaff = currentHourlyData.staffByDateShift?.[dk]?.[activeHourlyShift] ?? EMPTY_SHIFT_STAFF;
    const savedStaff = committedHourlyData[activeHourlyMachine]?.staffByDateShift?.[dk]?.[activeHourlyShift] ?? EMPTY_SHIFT_STAFF;
    if (
      liveStaff.productionShiftIncharge !== savedStaff.productionShiftIncharge ||
      liveStaff.qaExecutive !== savedStaff.qaExecutive ||
      liveStaff.hotEndChecker !== savedStaff.hotEndChecker ||
      liveStaff.machineOperator !== savedStaff.machineOperator
    ) {
      return true;
    }

    const liveCo = currentHourlyData.changeoverByDate?.[dk] ?? EMPTY_CHANGEOVER;
    const savedCo = committedHourlyData[activeHourlyMachine]?.changeoverByDate?.[dk] ?? EMPTY_CHANGEOVER;
    return (
      liveCo.endJobTime !== savedCo.endJobTime ||
      liveCo.newJobBottle !== savedCo.newJobBottle ||
      liveCo.mouldSetNo !== savedCo.mouldSetNo ||
      liveCo.newJobStartTime !== savedCo.newJobStartTime
    );
  }, [committedHourlyData, activeHourlyMachine, currentHourlyData, effectiveHourlyHour, activeHourlyShift]);

  useEffect(() => {
    if (!lastUpdatedAlert) return;
    const t = window.setTimeout(() => setLastUpdatedAlert(null), 5000);
    return () => window.clearTimeout(t);
  }, [lastUpdatedAlert]);

  useEffect(() => {
    if (!syncAlertBanner) return;
    const t = window.setTimeout(() => setSyncAlertBanner(null), 4500);
    return () => window.clearTimeout(t);
  }, [syncAlertBanner]);

  const handleHourlySave = async () => {
    if (hasAnyChangeoverField && (missingChangeoverFields.length > 0 || changeoverTimeOrderInvalid)) {
      setChangeoverValidationAttempted(true);
      notifyIncompleteChangeover(missingChangeoverFields, changeoverTimeOrderInvalid);
      return;
    }

    const saveDate = normalizeDateKey(currentHourlyData.date);
    const savedMachine = activeHourlyMachine;
    const savedSlotKey = effectiveHourlyHour;
    const savedShift = activeHourlyShift;
    const selectedSlotItem = slotTimelineItems.find((i) => i.key === savedSlotKey);
    const slotLabel = (selectedSlotItem?.label ?? savedSlotKey).trim();
    const savedRowsSnapshot = currentHourlyRows.map((r) => ({ ...r, defects: [...(r.defects ?? [])] }));
    const savedChangeover = { ...currentChangeover };
    const savedStaff = { ...currentShiftStaff };
    const reqVersion = ++saveRequestVersionRef.current;
    const editVersionAtSave = liveEditVersionRef.current;

    const rowsPayload = savedRowsSnapshot.map((r) => {
      const selectedDefects = (r.defects ?? []).map((d) => String(d || '').trim()).filter(Boolean);
      const touched = Boolean(r.mouldTouched);
      return {
        section: r.section,
        cavity: r.cavity,
        mould: touched ? r.mould.trim() : '',
        mouldTouched: touched,
        weight: r.weight.trim() || undefined,
        defects: selectedDefects,
        remark: r.remark.trim() || undefined,
      };
    });

    const resolveStaffId = (name: string): string | undefined => {
      const cleaned = name.trim().toLowerCase();
      if (!cleaned) return undefined;
      return dbEmployees.find((e) => (e.employee_name || '').trim().toLowerCase() === cleaned)?.employee_id;
    };

    const resolvedProduct = (displayHourlyProductName || savedChangeover.newJobBottle || '').trim() || undefined;
    const mouldSuffix = savedChangeover.mouldSetNo ? ` · Mould Set ${savedChangeover.mouldSetNo}` : '';

    const inchargeName = savedStaff.productionShiftIncharge.trim();
    const qaName = savedStaff.qaExecutive.trim();
    const checkerName = savedStaff.hotEndChecker.trim();
    const operatorName = savedStaff.machineOperator.trim();

    setHourlySaving(true);
    try {
      const resp = await qualityRepository.saveHourlyHotEnd({
        machineId: savedMachine,
        date: saveDate,
        shift: savedShift,
        product: resolvedProduct,
        hourSlot: slotLabel.slice(0, 20),
        clientId: clientIdRef.current,
        production_shift_incharge: inchargeName || undefined,
        qa_executive: qaName || undefined,
        hot_end_checker: checkerName || undefined,
        machine_operator: operatorName || undefined,
        production_shift_incharge_id: resolveStaffId(inchargeName),
        qa_executive_id: resolveStaffId(qaName),
        hot_end_checker_id: resolveStaffId(checkerName),
        machine_operator_id: resolveStaffId(operatorName),
        rows: rowsPayload,
      });

      const seqKey = `${resp.date}|${resp.machineId}|${resp.hourSlot}`;
      seqByKeyRef.current[seqKey] = Math.max(seqByKeyRef.current[seqKey] ?? 0, resp.seq);

      const commitSavedMachineSlice = (
        prev: Record<MachineId, HourlyHotEndMachineData>,
        isLiveState: boolean,
      ): Record<MachineId, HourlyHotEndMachineData> => {
        const machine = prev[savedMachine];
        const prevByDate = machine.byDateHour[saveDate] ?? makeHourRowsMap(savedMachine);
        const nextByDate: Record<string, HourlyHotEndRow[]> = { ...prevByDate };

        if (!isLiveState || (reqVersion === saveRequestVersionRef.current && editVersionAtSave === liveEditVersionRef.current)) {
          const currentSlotRows = nextByDate[savedSlotKey] ?? makeHourlyRows(savedMachine);
          nextByDate[savedSlotKey] = currentSlotRows.map((r) => {
            const snap = savedRowsSnapshot.find((sr) => sr.section === r.section && sr.cavity === r.cavity);
            if (!snap) return r;
            const touched = Boolean(snap.mouldTouched);
            return {
              ...r,
              mould: touched ? snap.mould : '',
              mouldTouched: touched,
              mouldCleared: snap.mouldCleared ?? r.mouldCleared,
              weight: snap.weight,
              defects: [...snap.defects],
              remark: snap.remark,
            };
          });
        }

        const prevStaffByDate = machine.staffByDateShift ?? {};
        const nextDateShifts: Partial<Record<1 | 2 | 3, HourlyShiftStaff>> = {
          ...(prevStaffByDate[saveDate] ?? {}),
          [savedShift]: savedStaff,
        };

        return {
          ...prev,
          [savedMachine]: {
            ...machine,
            date: machine.date || saveDate,
            byDateHour: { ...machine.byDateHour, [saveDate]: nextByDate },
            changeoverByDate: {
              ...(machine.changeoverByDate ?? {}),
              [saveDate]: savedChangeover,
            },
            staffByDateShift: {
              ...prevStaffByDate,
              [saveDate]: nextDateShifts,
            },
          },
        };
      };

      setCommittedHourlyData((prev) => commitSavedMachineSlice(prev, false));
      if (reqVersion === saveRequestVersionRef.current && editVersionAtSave === liveEditVersionRef.current) {
        setHourlyData((prev) => commitSavedMachineSlice(prev, true));
      }

      const jobCacheKey = `${savedMachine}|${saveDate}`;
      qualityRepository
        .load(saveDate)
        .then((res) => {
          if (!res.ok) return;
          const machineHourly = (res.hourly?.[String(savedMachine)] ?? {}) as Record<string, any>;
          const refreshedJobs: Record<string, HourJobInfo>[] = [0, 1, 2].map((si) => {
            const map: Record<string, HourJobInfo> = {};
            for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) {
              const entry = machineHourly?.[toApiTimeKey(t)];
              const jobId = normalizeJobId(entry?.job_id);
              map[t] = { time: t, jobId, jobName: resolveJobName(jobId) };
            }
            return map;
          });
          setJobsByMachineDate((prev) => ({ ...prev, [jobCacheKey]: refreshedJobs }));

          if (savedMachine === activeHourlyMachine && normalizeDateKey(currentHourlyData.date) === saveDate) {
            const byHour: Record<string, string> = {};
            let found = '';
            for (let si = 0; si < SHIFT_HOUR_LABELS.length; si++) {
              for (const t of (SHIFT_HOUR_LABELS[si] ?? [])) {
                const name = refreshedJobs[si]?.[t]?.jobName || '';
                if (name) {
                  byHour[t] = name;
                  if (!found) found = name;
                }
              }
            }
            setHourlyProductByHour(byHour);
            setHourlyProductName(found);
          }
        })
        .catch(() => {});

      setRegisterRefreshTick((t) => t + 1);
      if (!machineViewDateTouched) setMachineViewDate(saveDate);
      if (!hourTouched) setMachineViewHour(savedSlotKey);

      loadedDatesRef.current.add(saveDate);
      const rowWord = resp.saved_rows === 1 ? 'row' : 'rows';
      const toastMsg = `Saved ${resp.saved_rows} ${rowWord}`;
      const statusText = `${toastMsg}${mouldSuffix} (Machine ${savedMachine} · ${saveDate} · ${slotLabel}).`;

      toast.success(toastMsg);
      setHourlySaveStatus({ kind: 'submitted', message: statusText });

      setLastUpdatedAlert({
        machineId: savedMachine,
        hourSlot: slotLabel,
        message: statusText,
        timestamp: Date.now(),
      });
      setSyncAlertBanner({
        machineId: savedMachine,
        date: saveDate,
        hourSlot: slotLabel,
        hourKey: savedSlotKey,
        message: toastMsg,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Database save failed';
      toast.error(`Save failed: ${detail}`);
      setHourlySaveStatus({
        kind: 'error',
        message: `Save failed for Machine ${savedMachine} - ${slotLabel}: ${detail}`,
      });
    } finally {
      setHourlySaving(false);
    }
  };

  const activeJobNames = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const shift of currentMachineData.shifts) {
      for (const r of shift.rows) {
        const name = (r.jobName || '').trim();
        if (name && !seen.has(name)) { seen.add(name); names.push(name); }
      }
    }
    return names;
  }, [currentMachineData]);

  const last24hDefectSummary = useMemo(() => {
    const now = new Date();
    const slotForDate = (d: Date): HourSlot => {
      const h = d.getHours();
      const map: Record<number, HourSlot> = {
        0: '12 AM', 1: '1 AM', 2: '2 AM', 3: '3 AM', 4: '4 AM', 5: '5 AM', 6: '6 AM',
        7: '7 AM', 8: '8 AM', 9: '9 AM', 10: '10 AM', 11: '11 AM', 12: '12 PM',
        13: '1 PM', 14: '2 PM', 15: '3 PM', 16: '4 PM', 17: '5 PM', 18: '6 PM',
        19: '7 PM', 20: '8 PM', 21: '9 PM', 22: '10 PM', 23: '11 PM',
      };
      return map[h] ?? '7 AM';
    };

    // Last 24 hourly slots (including current hour), across date boundaries.
    const windowSlots: Array<{ dk: string; slot: HourSlot }> = [];
    const seenSlotKeys = new Set<string>();
    for (let i = 0; i < 24; i++) {
      const d = new Date(now.getTime() - i * 60 * 60 * 1000);
      const dk = dateToKey(d);
      const slot = slotForDate(d);
      const key = `${dk}__${slot}`;
      if (seenSlotKeys.has(key)) continue;
      seenSlotKeys.add(key);
      windowSlots.push({ dk, slot });
    }

    type DefectAgg = {
      name: string;
      count: number;
      byMachine: Map<number, number>;
      byMachineSection: Map<string, { machineId: number; section: number; count: number }>;
      byMachineSectionMould: Map<string, { machineId: number; section: number; mould: string; count: number }>;
    };

    const byDefect = new Map<string, DefectAgg>();
    let totalDefectOccurrences = 0;

    (MACHINES as MachineId[]).forEach((machineId) => {
      const byDateHour = committedHourlyData[machineId]?.byDateHour ?? {};
      for (const ws of windowSlots) {
        const rows = byDateHour[ws.dk]?.[ws.slot];
        if (!rows || rows.length === 0) continue;
        for (const row of rows) {
          const defects = (row.defects ?? []).map((d) => (d || '').trim()).filter(Boolean);
          if (defects.length === 0) continue;
          const mould = (row.mouldTouched ? row.mould : (getCommittedMouldFor(machineId, ws.dk, ws.slot, row.section, row.cavity) || row.mould || '')).trim();
          // count each defect name once per row entry occurrence
          const unique = Array.from(new Set(defects));
          for (const defectName of unique) {
            totalDefectOccurrences += 1;
            const k = defectName.toLowerCase();
            let agg = byDefect.get(k);
            if (!agg) {
              agg = { name: defectName, count: 0, byMachine: new Map(), byMachineSection: new Map(), byMachineSectionMould: new Map() };
              byDefect.set(k, agg);
            }
            agg.count += 1;
            agg.byMachine.set(machineId, (agg.byMachine.get(machineId) ?? 0) + 1);
            const msKey = `${machineId}__${row.section}`;
            const ms = agg.byMachineSection.get(msKey) ?? { machineId, section: row.section, count: 0 };
            ms.count += 1;
            agg.byMachineSection.set(msKey, ms);
            const mouldKey = mould || '-';
            const msmKey = `${machineId}__${row.section}__${mouldKey}`;
            const msm = agg.byMachineSectionMould.get(msmKey) ?? { machineId, section: row.section, mould: mouldKey, count: 0 };
            msm.count += 1;
            agg.byMachineSectionMould.set(msmKey, msm);
          }
        }
      }
    });

    const items = Array.from(byDefect.values())
      .map((agg) => {
        const topMachineEntry = Array.from(agg.byMachine.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
        const topSectionEntry = Array.from(agg.byMachineSection.values()).sort((a, b) => b.count - a.count || a.machineId - b.machineId || a.section - b.section)[0];
        const topMouldEntries = Array.from(agg.byMachineSectionMould.values())
          .filter((x) => x.machineId === topSectionEntry?.machineId && x.section === topSectionEntry?.section)
          .sort((a, b) => b.count - a.count || a.mould.localeCompare(b.mould));
        const topMould = topMouldEntries.length > 0 ? topMouldEntries.map((x) => x.mould).filter((m, i, arr) => arr.indexOf(m) === i).slice(0, 2).join(', ') : '-';
        return {
          name: agg.name,
          count: agg.count,
          topMachineId: topMachineEntry?.[0] ?? 0,
          topMachineCount: topMachineEntry?.[1] ?? 0,
          topSection: topSectionEntry?.section ?? 0,
          topSectionCount: topSectionEntry?.count ?? 0,
          topMould,
        };
      })
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    return {
      windowHours: 24,
      totalDefectOccurrences,
      top: items[0] ?? null,
      items: items.slice(0, 8),
      generatedAtLabel: `${dateToKey(now)} ${String(now.getHours()).padStart(2, '0')}:00`,
    };
  }, [committedHourlyData, getCommittedMouldFor]);

  const handleExport = async () => {
    try {
      setSaveStatus({ kind: 'idle', message: 'Preparing export...' });
      const exceljsModule = await import('exceljs');
      const ExcelJS = (exceljsModule as any).Workbook ? (exceljsModule as any) : (exceljsModule as any).default;
      const workbook = new ExcelJS.Workbook();
      const ws = workbook.addWorksheet('Hot End Inspection', {
        views: [{ state: 'frozen', ySplit: 5, xSplit: 2 }],
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      });

      const { sections, subCols, layoutName } = layout;
      const totalCols = 2 + (sections.length * subCols.length) + 1 + 2 + 1;

      const borderThin = { style: 'thin', color: { argb: 'FFCBD5E1' } } as const;
      const borderMed = { style: 'medium', color: { argb: 'FF64748B' } } as const;
      const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } } as const;
      const titleFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } } as const;
      const setBorder = (cell: any, opts: { top?: any; left?: any; bottom?: any; right?: any }) => {
        cell.border = { ...(cell.border || {}), ...opts };
      };

      ws.mergeCells(1, 1, 1, totalCols);
      const titleCell = ws.getCell(1, 1);
      titleCell.value = `Hot End Inspection Report — Machine ${activeMachine}`;
      titleCell.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
      titleCell.fill = titleFill;
      titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(1).height = 24;

      const meta = [
        ['Machine', `Machine ${activeMachine}`, 'Layout', layoutName],
        ['Date', currentMachineData.date || '-', 'Job Name(s)', activeJobNames.length ? activeJobNames.join(', ') : '-'],
      ];
      meta.forEach((m, i) => {
        const rIdx = 2 + i;
        ws.getRow(rIdx).height = 18;
        ws.getCell(rIdx, 1).value = m[0];
        ws.getCell(rIdx, 2).value = m[1];
        ws.getCell(rIdx, 3).value = m[2];
        ws.getCell(rIdx, 4).value = m[3];
        if (totalCols > 4) ws.mergeCells(rIdx, 4, rIdx, totalCols);
        [1, 3].forEach((c) => { const cell = ws.getCell(rIdx, c); cell.font = { bold: true, size: 10, color: { argb: 'FF334155' } }; cell.fill = headerFill; });
        [2, 4].forEach((c) => { const cell = ws.getCell(rIdx, c); cell.font = { size: 10, color: { argb: 'FF0F172A' } }; });
        for (let c = 1; c <= totalCols; c++) setBorder(ws.getCell(rIdx, c), { top: borderThin, bottom: borderThin, left: borderThin, right: borderThin });
      });

      const hr1 = 4, hr2 = 5;
      [hr1, hr2].forEach((r) => { ws.getRow(r).height = 18; });

      ws.mergeCells(hr1, 1, hr2, 1); ws.getCell(hr1, 1).value = 'Shift';
      ws.mergeCells(hr1, 2, hr2, 2); ws.getCell(hr1, 2).value = 'Sections';
      const checksStart = 3;
      const checksEnd = 2 + sections.length * subCols.length;
      // section numbers on row 1
      let col = checksStart;
      for (const sec of sections) {
        const start = col; const end = col + subCols.length - 1;
        ws.mergeCells(hr1, start, hr1, end); ws.getCell(hr1, start).value = sec;
        col = end + 1;
      }
      const effCol = checksEnd + 1;
      ws.mergeCells(hr1, effCol, hr2, effCol); ws.getCell(hr1, effCol).value = 'Eff%';
      const wFCol = effCol + 1; const wRCol = effCol + 2;
      ws.mergeCells(hr1, wFCol, hr1, wRCol); ws.getCell(hr1, wFCol).value = 'Weight';
      const remarkCol = wRCol + 1;
      ws.mergeCells(hr1, remarkCol, hr2, remarkCol); ws.getCell(hr1, remarkCol).value = 'Remark';

      // subcolumns + F/R on row 2
      col = checksStart;
      for (const _sec of sections) { for (let si = 0; si < subCols.length; si++) { ws.getCell(hr2, col).value = subCols[si]; col++; } }
      ws.getCell(hr2, wFCol).value = 'F'; ws.getCell(hr2, wRCol).value = 'R';

      for (let r = hr1; r <= hr2; r++) {
        for (let c = 1; c <= totalCols; c++) {
          const cell = ws.getCell(r, c);
          cell.fill = headerFill;
          cell.font = { bold: true, size: 10, color: { argb: 'FF1E293B' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          setBorder(cell, { top: borderThin, left: borderThin, bottom: borderThin, right: borderThin });
        }
      }
      for (let r = hr1; r <= hr2; r++) setBorder(ws.getCell(r, 2), { right: borderMed });
      col = checksStart;
      for (const _sec of sections) { const end = col + subCols.length - 1; for (let r = hr1; r <= hr2; r++) setBorder(ws.getCell(r, end), { right: borderMed }); col = end + 1; }
      for (let r = hr1; r <= hr2; r++) setBorder(ws.getCell(r, checksEnd), { right: borderMed });

      ws.getColumn(1).width = 10; ws.getColumn(2).width = 10;
      for (let c = checksStart; c <= checksEnd; c++) ws.getColumn(c).width = 6.5;
      ws.getColumn(effCol).width = 8; ws.getColumn(wFCol).width = 8; ws.getColumn(wRCol).width = 8; ws.getColumn(remarkCol).width = 24;

      let excelRow = hr2 + 1;
      const exportCacheKey = `${activeMachine}|${normalizeDateKey(currentMachineData.date)}`;
      const exportShifts = buildSyncedShiftsForMachine(
        currentMachineData,
        activeMachine,
        jobsByMachineDate[exportCacheKey] ?? [],
      );
      const mouldRowFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } } as const;
      const mouldChangedFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF9C3' } } as const;
      const mouldChangedBorder = { style: 'thin', color: { argb: 'FFEAB308' } } as const;

      exportShifts.forEach((shift, shiftIndex) => {
        const shiftLabel = SHIFT_LABELS[shiftIndex];
        const rows = shift.rows;
        const startRowForShift = excelRow;

        rows.forEach((row, rowIndex) => {
          const rr = ws.getRow(excelRow); rr.height = 18;
          const isMould = row.kind === 'mould';
          const mouldRow = row.kind === 'mould' ? row : null;
          const hourRow = row.kind === 'hour' ? row : null;
          const label = isMould ? 'Mould' : (hourRow?.time ?? '');
          ws.getCell(excelRow, 1).value = shiftLabel;
          ws.getCell(excelRow, 2).value = label;

          const changedCols = new Set<number>();
          let c = checksStart;
          for (const sec of sections) {
            for (let si = 0; si < subCols.length; si++) {
              const sub = subCols[si];
              const k = cellKey(sec, sub);
              if (isMould) {
                ws.getCell(excelRow, c).value = mouldRow?.checks[k] ?? '';
                if (mouldRow?.changedKeys?.[k]) changedCols.add(c);
              } else {
                const syncedDefs = hourRow?.time
                  ? getHourlyDefectsFor(activeMachine, currentMachineData.date, hourRow.time, sec, sub)
                  : [];
                const legacy = (hourRow?.values.checks[k] ?? '').trim();
                const v = syncedDefs.length > 0 ? syncedDefs.join(', ') : legacy;
                ws.getCell(excelRow, c).value = v || '';
              }
              c++;
            }
          }
          ws.getCell(excelRow, effCol).value = (isMould ? mouldRow?.eff : hourRow?.values.eff) || '';
          ws.getCell(excelRow, wFCol).value = (isMould ? mouldRow?.weightF : hourRow?.values.weightF) || '';
          ws.getCell(excelRow, wRCol).value = (isMould ? mouldRow?.weightR : hourRow?.values.weightR) || '';
          ws.getCell(excelRow, remarkCol).value = (isMould ? mouldRow?.remark : hourRow?.values.remark) || '';

          const isLastInShift = rowIndex === rows.length - 1;
          for (let cc = 1; cc <= totalCols; cc++) {
            const cell = ws.getCell(excelRow, cc);
            const isChangedMouldCell = isMould && changedCols.has(cc);
            cell.font = {
              size: 10,
              bold: isMould || cc <= 2,
              color: { argb: isChangedMouldCell ? 'FF713F12' : 'FF1E293B' },
            };
            if (isChangedMouldCell) {
              cell.fill = mouldChangedFill;
            } else if (isMould && cc >= 2) {
              cell.fill = mouldRowFill;
            }
            cell.alignment = { horizontal: cc === 2 || cc === remarkCol ? 'left' : 'center', vertical: 'middle' };
            let isGroupEnd = cc === 2 || cc === checksEnd;
            if (!isGroupEnd && cc >= checksStart && cc <= checksEnd) {
              const offset = cc - checksStart;
              isGroupEnd = ((offset + 1) % subCols.length) === 0;
            }
            setBorder(cell, {
              top: isChangedMouldCell ? mouldChangedBorder : borderThin,
              left: isChangedMouldCell ? mouldChangedBorder : borderThin,
              bottom: isLastInShift ? borderMed : (isChangedMouldCell ? mouldChangedBorder : borderThin),
              right: isGroupEnd ? borderMed : (isChangedMouldCell ? mouldChangedBorder : borderThin),
            });
          }
          const shiftCell = ws.getCell(excelRow, 1);
          shiftCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: shiftIndex === 0 ? 'FFEAF2FF' : shiftIndex === 1 ? 'FFE8FAF0' : 'FFFFFCE8' } };
          shiftCell.font = { bold: true, size: 10, color: { argb: shiftIndex === 0 ? 'FF3B72CC' : shiftIndex === 1 ? 'FF2D8A58' : 'FFB07C1A' } };
          shiftCell.alignment = { horizontal: 'left', vertical: 'top' };
          excelRow++;
        });

        const endRowForShift = excelRow - 1;
        if (endRowForShift > startRowForShift) ws.mergeCells(startRowForShift, 1, endRowForShift, 1);
        setBorder(ws.getCell(startRowForShift, 1), { bottom: borderMed, right: borderMed, left: borderThin, top: borderThin });
        setBorder(ws.getCell(endRowForShift, 1), { bottom: borderMed });
      });

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const datePart = (currentMachineData.date || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
      a.href = url; a.download = `Hot_End_Inspection_M${activeMachine}_${datePart}.xlsx`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setSaveStatus({ kind: 'exported', message: `Exported Machine ${activeMachine} report.` });
    } catch (err) {
      console.error('Hot end export failed', err);
      setSaveStatus({ kind: 'error', message: 'Export failed. Please try again.' });
    }
  };

  const isMachineView = activeTab === 'machine-view';
  const isHourlyHotEnd = activeTab === 'hourly-hot-end';

  return (
    <div
      className={`p-1.5 sm:p-3 lg:p-6 w-full max-w-[1800px] mx-auto animate-in fade-in duration-200 ${
        isHourlyHotEnd
          ? 'min-h-[calc(100dvh-var(--app-header-h))] flex flex-col md:h-[calc(100dvh-var(--app-header-h))] md:overflow-hidden'
          : 'min-h-[calc(100dvh-var(--app-header-h))] lg:h-[calc(100dvh-var(--app-header-h))]'
      }`}
      style={{ ['--app-header-h' as any]: `${appHeaderH}px` }}
    >
      <Toaster position="bottom-right" richColors />
      <div
        className={`min-h-0 flex flex-col bg-white border border-slate-200 rounded-lg sm:rounded-xl shadow-sm ${
          isHourlyHotEnd
            ? 'md:flex-1 md:h-full md:overflow-hidden'
            : 'overflow-visible lg:overflow-hidden lg:h-full'
        }`}
      >
        <div className="shrink-0 bg-white z-20">
          <div className="px-2 sm:px-4 md:px-5 pt-2 sm:pt-3 border-b border-slate-200 bg-white flex items-center justify-between gap-2">
            <div className="grid flex-1 grid-cols-4 gap-1 sm:flex sm:items-center sm:gap-1 sm:overflow-x-auto sm:[scrollbar-width:none] sm:[&::-webkit-scrollbar]:hidden sm:[-webkit-overflow-scrolling:touch]">
              {TOP_TABS.map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    aria-label={tab.label}
                    title={tab.label}
                    className={`relative flex min-w-0 items-center justify-center px-1.5 py-2 text-xs sm:shrink-0 sm:px-4 sm:py-2.5 sm:text-sm sm:font-semibold sm:whitespace-nowrap sm:border-b-2 sm:transition-colors ${active ? 'border-blue-700 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'}`}
                  >
                    <span className="sm:hidden" aria-hidden="true">{tab.icon}</span>
                    <span className="hidden sm:inline">{tab.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5 shrink-0 mb-1">
              <span
                className={`hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                  realtimeConnected
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                    : 'border-slate-200 bg-slate-50 text-slate-500'
                }`}
                title={realtimeConnected ? 'Live cross-device sync active' : 'Reconnecting live sync...'}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${realtimeConnected ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`}
                  aria-hidden="true"
                />
                {realtimeConnected ? 'Live' : 'Connecting'}
              </span>
              <button
                type="button"
                onClick={() => void refreshInspectionViews({ showFeedback: true })}
                disabled={manualRefreshing}
                aria-label="Refresh Machine View and Hot End Inspection Register"
                title={`Refresh Machine View & Register now (auto-refreshes every 1 min${lastSyncedTimeLabel ? ` · Last updated ${lastSyncedTimeLabel}` : ''})`}
                className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-slate-50 hover:text-slate-900 hover:border-slate-300 disabled:opacity-60 transition-colors"
              >
                <RefreshCw
                  className={`h-3 w-3 ${manualRefreshing ? 'animate-spin text-blue-600' : 'text-slate-500'}`}
                  aria-hidden="true"
                />
                <span className="hidden md:inline">{manualRefreshing ? 'Refreshing' : 'Refresh'}</span>
              </button>
            </div>
          </div>

          {syncAlertBanner && (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-200 bg-emerald-50/90 px-3 py-2 text-xs text-emerald-900 sm:px-5"
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="inline-flex items-center rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white">
                  Synced
                </span>
                <span className="font-bold">
                  Machine {syncAlertBanner.machineId} · {syncAlertBanner.date} · {syncAlertBanner.hourSlot}
                </span>
                <span className="text-emerald-800 truncate">{syncAlertBanner.message}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setMachineViewDateTouched(true);
                    setMachineViewDate(syncAlertBanner.date);
                    setHourTouched(true);
                    setMachineViewHour(syncAlertBanner.hourKey);
                    setActiveTab('machine-view');
                  }}
                  className="rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100 transition-colors"
                >
                  View in Machine View
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveMachine(syncAlertBanner.machineId);
                    setRegisterDateTouched(true);
                    setFormData((prev) => ({
                      ...prev,
                      [syncAlertBanner.machineId]: {
                        ...prev[syncAlertBanner.machineId],
                        date: syncAlertBanner.date,
                      },
                    }));
                    setActiveTab('hot-end');
                  }}
                  className="rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100 transition-colors"
                >
                  View in Register
                </button>
                <button
                  type="button"
                  onClick={() => setSyncAlertBanner(null)}
                  aria-label="Dismiss sync notification"
                  className="rounded p-1 text-emerald-700 hover:bg-emerald-200/60"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          <div className="px-2 sm:px-4 md:px-5 py-2 sm:py-4 border-b border-slate-200 bg-white">
            {activeTab === 'machine-view' && (
              <div className="bg-slate-50/60 border border-slate-200 rounded-lg p-2.5 sm:p-3 md:p-4">
                <div className="flex flex-col gap-2 sm:gap-3 lg:flex-row lg:items-end lg:justify-between">
                  <div className="flex flex-wrap items-end gap-2 sm:gap-3">
                    <label className="block">
                      <span className="block text-[11px] sm:text-xs font-bold text-slate-700 mb-1">Date</span>
                      <input
                        type="date"
                        value={effectiveMachineViewDate}
                        onChange={(e) => { setMachineViewDateTouched(true); setMachineViewDate(e.target.value); }}
                        className="w-[150px] sm:w-[170px] max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                      />
                    </label>
                    <label className="block">
                      <span className="block text-[11px] sm:text-xs font-bold text-slate-700 mb-1">Hour</span>
                      <select
                        value={effectiveMachineViewHour}
                        onChange={(e) => { setHourTouched(true); const slot = e.target.value as HourSlot; setMachineViewHour(slot); setActiveHourlyHour(slot); }}
                        className="w-[110px] sm:w-[130px] max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                      >
                        {HOURLY_TIME_SLOTS.map((slot) => (
                          <option key={slot} value={slot}>{slot}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="text-[11px] font-semibold text-blue-700">Active hour: {effectiveMachineViewHour}</div>
                </div>
              </div>
            )}

            {activeTab === 'hot-end' && (
              <div className="space-y-2">
                <div className="bg-slate-50/60 border border-slate-200 rounded-lg p-2.5 sm:px-4 sm:py-2.5">
                  {/* Mobile/tablet compact toggle row */}
                  <div className="flex items-center justify-between gap-2 xl:hidden">
                    <button
                      type="button"
                      onClick={() => setFiltersOpen((v) => !v)}
                      className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 min-w-0"
                      aria-expanded={filtersOpen}
                      aria-controls="hot-end-filters"
                    >
                      <span className="shrink-0">{filtersOpen ? 'Hide filters' : 'Filters'}</span>
                      <span className="text-[10px] text-slate-500 truncate max-w-[150px]">{currentMachineData.date || 'No date'} · M{activeMachine}</span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button type="button" onClick={handleSave} className="inline-flex h-8 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors">Save</button>
                      <button type="button" onClick={handleExport} className="inline-flex h-8 items-center justify-center rounded-lg border border-blue-700 bg-blue-700 px-3 text-xs font-semibold text-white hover:bg-blue-800 transition-colors shadow-sm">Export</button>
                    </div>
                  </div>

                  <div id="hot-end-filters" className={`${filtersOpen ? 'mt-2 block' : 'hidden'} xl:mt-0 xl:block`}>
                    <div className="flex flex-wrap items-center gap-2 xl:flex-nowrap">
                      <div className="flex items-center gap-1.5 shrink-0">
                        {MACHINES.map((m) => {
                          const active = activeMachine === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setActiveMachine(m)}
                              className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors text-center whitespace-nowrap ${active ? 'bg-blue-700 text-white border-blue-700 shadow-sm' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'}`}
                              aria-pressed={active}
                            >
                              <span className="sm:hidden">M{m}</span>
                              <span className="hidden sm:inline">Machine {m}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="hidden xl:block h-6 border-l border-slate-200 ml-2 mr-1" aria-hidden="true" />

                      <label className="inline-flex items-center gap-1.5 shrink-0 xl:ml-4">
                        <span className="text-[11px] sm:text-xs font-semibold text-slate-600 whitespace-nowrap">Date</span>
                        <input
                          type="date"
                          value={currentMachineData.date}
                          onChange={(e) => setDateField(e.target.value)}
                          className="h-8 w-[140px] sm:w-[150px] max-w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        />
                      </label>

                      <div className="inline-flex items-center gap-1.5 min-w-[160px] max-w-[280px] flex-1">
                        <span className="text-[11px] sm:text-xs font-semibold text-slate-600 whitespace-nowrap">Job Name(s)</span>
                        <div className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 flex items-center text-xs font-semibold text-slate-800 truncate" title={activeJobNames.join(', ')}>
                          {activeJobNames.length > 0 ? activeJobNames.join(', ') : <span className="text-slate-400 font-normal">{jobsLoading ? 'Loading...' : '-'}</span>}
                        </div>
                      </div>

                      <div className="hidden xl:flex items-center gap-1.5 shrink-0 ml-auto">
                        <button type="button" onClick={handleSave} className="inline-flex h-8 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors">Save</button>
                        <button type="button" onClick={handleExport} className="inline-flex h-8 items-center justify-center rounded-lg border border-blue-700 bg-blue-700 px-3 text-xs font-semibold text-white hover:bg-blue-800 transition-colors shadow-sm">Export</button>
                        {saveStatus.kind !== 'idle' && (
                          <span className={`text-[11px] font-semibold whitespace-nowrap ${saveStatus.kind === 'exported' ? 'text-emerald-700' : saveStatus.kind === 'error' ? 'text-red-600' : 'text-slate-600'}`} role="status" aria-live="polite">{saveStatus.message}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  {saveStatus.kind !== 'idle' && (
                    <p className={`xl:hidden mt-1.5 text-[11px] font-semibold ${saveStatus.kind === 'exported' ? 'text-emerald-700' : saveStatus.kind === 'error' ? 'text-red-600' : 'text-slate-600'}`} role="status" aria-live="polite">{saveStatus.message}</p>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'hourly-hot-end' && (
              <div className="space-y-2">
                <div className="bg-slate-50/60 border border-slate-200 rounded-lg p-2.5 sm:px-3.5 sm:py-2.5">
                  {/* Mobile/tablet compact toggle row */}
                  <div className="flex items-center justify-between gap-2 lg:hidden">
                    <button
                      type="button"
                      onClick={() => setFiltersOpen((v) => !v)}
                      className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 min-w-0"
                      aria-expanded={filtersOpen}
                      aria-controls="hourly-filters"
                    >
                      <span className="shrink-0">{filtersOpen ? 'Hide filters' : 'Filters'}</span>
                      <span className="text-[10px] text-slate-500 truncate">{currentHourlyData.date || 'No date'} · M{activeHourlyMachine} · {effectiveHourlyHour}</span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isHourlyDirty && (
                        <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                          Unsaved changes
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={handleHourlySave}
                        disabled={hourlySaving}
                        className="inline-flex h-8 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors shrink-0"
                      >
                        {hourlySaving ? 'Saving...' : 'Save'}
                      </button>
                    </div>
                  </div>

                  <div id="hourly-filters" className={`${filtersOpen ? 'mt-2 block' : 'hidden'} lg:mt-0 lg:block`}>
                    {/* Compact responsive toolbar: Machines + Date + Shift + 4 Shift Staff Dropdowns + Save (Product lives inside Job Changeover card) */}
                    <div className="flex flex-wrap items-end gap-2 gap-y-2">
                      <div className="flex items-center gap-1.5 shrink-0">
                        {MACHINES.map((m) => {
                          const active = activeHourlyMachine === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setActiveHourlyMachine(m)}
                              className={`h-8 px-2.5 sm:px-3 rounded-lg text-xs font-semibold border transition-colors text-center whitespace-nowrap ${active ? 'bg-blue-700 text-white border-blue-700 shadow-sm' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'}`}
                              aria-pressed={active}
                            >
                              <span className="sm:hidden">M{m}</span>
                              <span className="hidden sm:inline">Machine {m}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="hidden lg:block h-6 border-l border-slate-200 mx-0.5 self-center" aria-hidden="true" />

                      <label className="inline-flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] sm:text-xs font-semibold text-slate-600 whitespace-nowrap">Date</span>
                        <input
                          type="date"
                          value={currentHourlyData.date}
                          onChange={(e) => setHourlyDate(e.target.value)}
                          placeholder="dd-mm-yyyy"
                          className="h-8 w-[122px] sm:w-[132px] max-w-full rounded-md border border-slate-300 bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        />
                      </label>

                      <label className="inline-flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] sm:text-xs font-semibold text-slate-600 whitespace-nowrap">Shift</span>
                        <select
                          value={activeHourlyShift}
                          onChange={(e) => {
                            const v = Number(e.target.value) as 1 | 2 | 3;
                            const firstInShift = slotTimelineItems.find((item) => shiftForCycleMin(item.cycleMin) === v);
                            const fallbackSlot = (v === 1 ? '7 AM' : v === 2 ? '3 PM' : '11 PM') as HourSlot;
                            const slot = firstInShift?.key ?? fallbackSlot;
                            setHourTouched(true);
                            setActiveHourlyHour(slot);
                            setMachineViewHour(slot);
                          }}
                          className="h-8 w-[62px] sm:w-[68px] max-w-full rounded-md border border-slate-300 bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        >
                          <option value={1}>1</option>
                          <option value={2}>2</option>
                          <option value={3}>3</option>
                        </select>
                      </label>

                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-1.5 w-full lg:flex-1 lg:min-w-[460px]">
                        {(
                          [
                            { key: 'productionShiftIncharge', label: 'Production Shift Incharge', groupLabel: 'Incharge / Supervisor Staff', opts: staffOptionsByRole.productionShiftIncharge },
                            { key: 'qaExecutive', label: 'Q.A. Executive', groupLabel: 'Q.A. Executive Staff', opts: staffOptionsByRole.qaExecutive },
                            { key: 'hotEndChecker', label: 'Hot End Checker', groupLabel: 'Checker Staff', opts: staffOptionsByRole.hotEndChecker },
                            { key: 'machineOperator', label: 'Machine Operator', groupLabel: 'Operator Staff', opts: staffOptionsByRole.machineOperator },
                          ] as const
                        ).map(({ key, label, groupLabel, opts }) => {
                          const val = currentShiftStaff[key] ?? '';
                          const hasCustomVal = Boolean(val && !opts.allStaff.includes(val));
                          const showGroups = opts.roleMatched.length > 0 && opts.otherStaff.length > 0;
                          return (
                            <label key={key} className="block min-w-0">
                              <span className="block text-[10px] font-semibold text-slate-600 leading-tight mb-0.5 truncate" title={label}>
                                {label}
                              </span>
                              <select
                                value={val}
                                onChange={(e) => updateHourlyShiftStaff({ [key]: e.target.value })}
                                aria-label={label}
                                className={`h-8 w-full min-w-0 rounded-md border border-slate-300 bg-white px-2 text-xs font-semibold outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 ${
                                  val ? 'text-slate-800' : 'text-slate-400'
                                }`}
                              >
                                <option value="">{val ? 'Clear / None' : 'Select...'}</option>
                                {hasCustomVal && <option value={val}>{val}</option>}
                                {showGroups ? (
                                  <>
                                    <optgroup label={groupLabel}>
                                      {opts.roleMatched.map((name) => (
                                        <option key={`${key}-role-${name}`} value={name}>{name}</option>
                                      ))}
                                    </optgroup>
                                    <optgroup label="All Staff">
                                      {opts.otherStaff.map((name) => (
                                        <option key={`${key}-all-${name}`} value={name}>{name}</option>
                                      ))}
                                    </optgroup>
                                  </>
                                ) : (
                                  opts.allStaff.map((name) => (
                                    <option key={`${key}-${name}`} value={name}>{name}</option>
                                  ))
                                )}
                              </select>
                            </label>
                          );
                        })}
                      </div>

                      <div className="hidden lg:flex items-center gap-2 ml-auto shrink-0">
                        {isHourlyDirty && (
                          <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800 whitespace-nowrap">
                            Unsaved changes
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={handleHourlySave}
                          disabled={hourlySaving}
                          className="inline-flex h-8 items-center justify-center rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors"
                        >
                          {hourlySaving ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {hourlySaveStatus.kind !== 'idle' && (
                    <p className={`mt-1.5 text-[11px] font-semibold ${hourlySaveStatus.kind === 'exported' ? 'text-emerald-700' : hourlySaveStatus.kind === 'error' ? 'text-red-600' : 'text-slate-600'}`} role="status" aria-live="polite">{hourlySaveStatus.message}</p>
                  )}
                  {pushStatus && (
                    pushStatus.state === 'ios_needs_home_screen' ||
                    pushStatus.state === 'denied' ||
                    pushStatus.state === 'unsupported'
                  ) && (
                    <p className="mt-1.5 text-[11px] font-medium text-amber-700" role="note">
                      {pushStatus.state === 'ios_needs_home_screen'
                        ? 'Notifications not enabled on this iPhone — Add to Home Screen first, then enable in Profile / Settings.'
                        : pushStatus.state === 'denied'
                        ? 'Notifications are blocked in your browser — unblock site notifications in browser settings to receive defect alerts.'
                        : 'Push notifications are not supported on this browser.'}
                    </p>
                  )}

                  <div className="mt-2 pt-2 border-t border-slate-100">
                    <div className="grid grid-cols-4 gap-1.5 pb-0.5 sm:flex sm:flex-wrap sm:gap-1.5 sm:overflow-visible [scrollbar-width:thin] [-webkit-overflow-scrolling:touch]">
                      {currentTimelineItems.map((item) => {
                        if (item.kind === 'gap') {
                          return (
                            <div
                              key={item.key}
                              title={`Job Changeover gap: ${item.durationLabel} (${hhmmToDisplayLabel(currentChangeover.endJobTime) ?? ''} → ${hhmmToDisplayLabel(currentChangeover.newJobStartTime) ?? ''})`}
                              className="inline-flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-dashed border-amber-400 bg-amber-50/90 px-1.5 text-[11px] font-bold text-amber-900 shadow-xs sm:px-2.5"
                            >
                              <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                              <span>{item.label}</span>
                              <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-950 tabular-nums">
                                {item.durationLabel}
                              </span>
                            </div>
                          );
                        }
                        const active = effectiveHourlyHour === item.key;
                        const isSplit = item.isSplit;
                        return (
                          <button
                            key={item.key}
                            type="button"
                            onClick={() => { setHourTouched(true); setActiveHourlyHour(item.key); setMachineViewHour(item.key); }}
                            className={`h-7 px-1.5 sm:px-2 rounded-md text-[11px] font-bold border transition-colors min-w-0 sm:min-w-[58px] shrink-0 ${
                              active
                                ? (isSplit ? 'bg-amber-500 text-white border-amber-600 shadow-sm ring-2 ring-amber-200' : 'bg-blue-700 text-white border-blue-700 shadow-sm')
                                : (isSplit
                                  ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100 hover:border-amber-400 ring-1 ring-amber-200'
                                  : 'bg-white text-slate-600 border-slate-200 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200')
                            }`}
                            title={isSplit ? `Split interval: ${item.label}` : item.label}
                            aria-pressed={active}
                          >
                            {isSplit ? `● ${item.label}` : item.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'cold-end' && (<div className="pt-1"><p className="text-sm font-semibold text-slate-700">Cold End Inspection</p><p className="text-xs text-slate-500 mt-0.5">Select a tab to configure this view.</p></div>)}
          </div>
        </div>

        <div
          className={`flex-1 min-h-0 p-1.5 sm:p-3 md:p-5 bg-slate-50/30 ${
            isHourlyHotEnd
              ? 'overflow-visible flex flex-col md:overflow-hidden'
              : activeTab === 'hot-end'
              ? 'overflow-hidden flex flex-col'
              : 'overflow-visible lg:overflow-auto'
          }`}
        >
          {activeTab === 'machine-view' && (
            <div className="space-y-2">
              {hourlyDataLoading && (
                <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800" role="status">
                  Loading saved inspection data...
                </div>
              )}
              {hourlyLoadError && !hourlyDataLoading && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700" role="alert">
                  <span>Failed to load inspection data: {hourlyLoadError}</span>
                  <button
                    type="button"
                    onClick={() => {
                      loadedDatesRef.current.delete(prevTargetDate);
                      loadedDatesRef.current.delete(activeTargetDate);
                      setHourlyReloadTick((t) => t + 1);
                    }}
                    className="rounded border border-red-300 bg-white px-2.5 py-1 text-[11px] font-bold text-red-700 hover:bg-red-100"
                  >
                    Retry
                  </button>
                </div>
              )}
              <MachineView
              machines={machineConfigs}
              lastUpdatedAlert={lastUpdatedAlert}
              onSelectMachine={(machine) => {
                const id = machine.id;
                if (id === 1 || id === 2 || id === 3 || id === 4) {
                  setActiveHourlyMachine(id);
                  setActiveHourlyHour(effectiveMachineViewHour);
                  setHourlyData((prev) => ({ ...prev, [id]: { ...prev[id], date: effectiveMachineViewDate || prev[id].date } }));
                  setActiveTab('hourly-hot-end');
                }
              }}
              onSelectGob={(selection) => {
                const id = selection.machine.id;
                if (id === 1 || id === 2 || id === 3 || id === 4) {
                  setActiveHourlyMachine(id);
                  setActiveHourlyHour(effectiveMachineViewHour);
                  setHourlyData((prev) => ({ ...prev, [id]: { ...prev[id], date: effectiveMachineViewDate || prev[id].date } }));
                  setActiveTab('hourly-hot-end');
                }
              }}
            />
            </div>
          )}
          {activeTab === 'cold-end' && (<EmptyState title="Cold End Inspection" description="This view is reserved for cold end inspection records. Configure inspection checkpoints, defect logging, and review workflows here when the cold end module is defined." />)}
          {activeTab === 'hourly-hot-end' && (
            <div className="grid grid-cols-1 grid-rows-[auto_auto_auto] md:grid-rows-[minmax(0,1fr)_auto] 2xl:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-rows-[minmax(0,1fr)] gap-3 min-h-0 min-w-0 flex-1 md:h-full md:overflow-hidden">
              <div className="min-w-0 min-h-0 flex flex-col gap-2 max-md:order-2 md:h-full md:overflow-hidden 2xl:col-start-1 2xl:row-start-1">
                {hourlyDataLoading && (
                  <div className="shrink-0 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800" role="status">
                    Loading saved inspection data...
                  </div>
                )}
                {hourlyLoadError && !hourlyDataLoading && (
                  <div className="shrink-0 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700" role="alert">
                    <span>Failed to load inspection data: {hourlyLoadError}</span>
                    <button
                      type="button"
                      onClick={() => {
                        loadedDatesRef.current.delete(prevTargetDate);
                        loadedDatesRef.current.delete(activeTargetDate);
                        setHourlyReloadTick((t) => t + 1);
                      }}
                      className="rounded border border-red-300 bg-white px-2.5 py-1 text-[11px] font-bold text-red-700 hover:bg-red-100"
                    >
                      Retry
                    </button>
                  </div>
                )}
                <HourlyHotEndTable
                  rows={currentHourlyRows}
                  machine={activeHourlyMachine}
                  dateKey={dateKey}
                  defectGroups={defectGroups}
                  defectsLoading={defectsLoading}
                  onRowChange={updateHourlyRow}
                  onRowDefectsChange={updateHourlyRowDefects}
                  onCellFocus={handleHourlyCellFocus}
                  onCellBlur={handleHourlyCellBlur}
                  getEffectiveMould={getActiveEffectiveMould}
                />
              </div>

              {/* Right panel: pinned job changeover + locked 24h summary across all 4 machines */}
              <aside className="contents min-w-0 [scrollbar-width:thin] md:block md:max-h-[38vh] md:overflow-y-auto md:self-start md:space-y-3 2xl:col-start-2 2xl:row-start-1 2xl:max-h-full">
                {/* Job Changeover (per machine + date) directly above the locked defect summary */}
                <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden max-md:order-first">
                  <div className="px-3.5 py-2.5 border-b border-slate-200 bg-gradient-to-b from-slate-50 to-white">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="text-[12px] font-extrabold uppercase tracking-[0.08em] text-[#1e3a5f]">Job Changeover</h4>
                        <p className="mt-0.5 text-[10px] text-slate-500 leading-snug">Machine {activeHourlyMachine} · {dateKey}</p>
                      </div>
                      {syncedChangeoverKeys[`${dateKey}|${activeHourlyMachine}`] ? (
                        <span className="shrink-0 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">Synced</span>
                      ) : (
                        <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[9px] font-bold text-amber-700">Local</span>
                      )}
                    </div>
                  </div>
                  <div className="p-3 grid grid-cols-1 gap-2">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11px] font-semibold text-slate-600 whitespace-nowrap">Product</span>
                      <div
                        className="h-8 min-w-[160px] max-w-[210px] rounded-md border border-slate-200 bg-slate-50 px-2.5 flex items-center text-xs sm:text-sm font-semibold text-slate-800 truncate"
                        title={displayHourlyProductName || ''}
                      >
                        {currentHourlyData.date
                          ? (hourlyProductLoading
                              ? <span className="text-slate-400 font-normal">Loading...</span>
                              : (displayHourlyProductName || <span className="text-slate-400 font-normal">-</span>))
                          : <span className="text-slate-400 font-normal">-</span>}
                      </div>
                    </div>

                    <label className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11px] font-semibold text-slate-600 whitespace-nowrap">
                        End Job <span className="text-red-500">*</span>
                      </span>
                      <input
                        type="time"
                        value={currentChangeover.endJobTime}
                        onChange={(e) => updateHourlyChangeover({ endJobTime: e.target.value }, { notifyIfIncomplete: true })}
                        className={`h-8 w-[128px] max-w-full rounded-md border bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 ${
                          showChangeoverValidation && !String(currentChangeover.endJobTime || '').trim()
                            ? 'border-red-400 bg-red-50/40'
                            : 'border-slate-300'
                        }`}
                      />
                    </label>

                    <label className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11px] font-semibold text-slate-600 whitespace-nowrap">
                        New Job <span className="text-red-500">*</span>
                      </span>
                      <select
                        value={currentChangeover.newJobBottle}
                        onChange={(e) => updateHourlyChangeover({ newJobBottle: e.target.value }, { notifyIfIncomplete: true })}
                        className={`h-8 min-w-[160px] max-w-[210px] rounded-md border bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 ${
                          showChangeoverValidation && !String(currentChangeover.newJobBottle || '').trim()
                            ? 'border-red-400 bg-red-50/40'
                            : 'border-slate-300'
                        }`}
                        title="Machine-wise bottles from Bottle Master"
                      >
                        <option value="">Select new job</option>
                        {hourlyBottleOptions.map((b: any) => {
                          const id = String(b.id ?? b.name ?? '');
                          const name = resolveBottleName(String(b.name ?? b.bottleName ?? b.bottle_name ?? b.id ?? ''));
                          return <option key={id || name} value={id}>{name}</option>;
                        })}
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11px] font-semibold text-slate-600 whitespace-nowrap">
                        Mould Set no. <span className="text-red-500">*</span>
                      </span>
                      <input
                        type="text"
                        value={currentChangeover.mouldSetNo ?? ''}
                        onChange={(e) => updateHourlyChangeover({ mouldSetNo: e.target.value })}
                        onBlur={() => {
                          if (hasAnyChangeoverField && missingChangeoverFields.length > 0) {
                            notifyIncompleteChangeover(missingChangeoverFields, changeoverTimeOrderInvalid);
                          }
                        }}
                        placeholder="Enter mould set no."
                        className={`h-8 w-[160px] max-w-[210px] rounded-md border bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 placeholder:font-normal placeholder:text-slate-400 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 ${
                          showChangeoverValidation && !String(currentChangeover.mouldSetNo || '').trim()
                            ? 'border-red-400 bg-red-50/40'
                            : 'border-slate-300'
                        }`}
                      />
                    </label>

                    <label className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11px] font-semibold text-slate-600 whitespace-nowrap">
                        Start Time <span className="text-red-500">*</span>
                      </span>
                      <input
                        type="time"
                        value={currentChangeover.newJobStartTime}
                        onChange={(e) => updateHourlyChangeover({ newJobStartTime: e.target.value }, { notifyIfIncomplete: true })}
                        className={`h-8 w-[128px] max-w-full rounded-md border bg-white px-2 text-xs sm:text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 ${
                          showChangeoverValidation && (!String(currentChangeover.newJobStartTime || '').trim() || changeoverTimeOrderInvalid)
                            ? 'border-red-400 bg-red-50/40'
                            : 'border-slate-300'
                        }`}
                      />
                    </label>

                    {showChangeoverValidation && changeoverValidationMessage && (
                      <div
                        role="alert"
                        aria-live="assertive"
                        className="rounded-md border border-red-300 bg-red-50 px-2.5 py-2 text-[11px] font-semibold text-red-800 leading-snug"
                      >
                        <div className="font-extrabold text-red-900">Incomplete Job Changeover</div>
                        <div className="mt-0.5">{changeoverValidationMessage}</div>
                      </div>
                    )}

                    {changeoverGapInfo && (
                      <div className="flex items-center justify-between rounded border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] font-bold text-amber-900">
                        <span>Job Change Gap</span>
                        <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-950 tabular-nums">
                          {changeoverGapInfo.durationLabel}
                        </span>
                      </div>
                    )}

                    {currentChangeover.activeJobId && !showChangeoverValidation && (
                      <div className="rounded border border-blue-200 bg-blue-50 px-2 py-1.5 text-[10px] font-bold text-blue-700">
                        Active Job ID: {currentChangeover.activeJobId}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      {hasAnyChangeoverField && (
                        <button
                          type="button"
                          onClick={handleClearJobChange}
                          className="h-7 rounded-md border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
                        >
                          Clear
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleApplyJobChange}
                        className="h-7 rounded-md border border-blue-700 bg-blue-700 px-3 text-[11px] font-semibold text-white hover:bg-blue-800 transition-colors shadow-xs"
                      >
                        Apply Job Change
                      </button>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden max-md:order-3">
                  <div className="px-3.5 py-3 border-b border-slate-200 bg-gradient-to-b from-slate-50 to-white">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="text-[12px] font-extrabold uppercase tracking-[0.08em] text-[#1e3a5f]">Most Occurring Defects</h4>
                        <p className="mt-0.5 text-[10px] text-slate-500 leading-snug">Last 24 hours · All 4 machines</p>
                      </div>
                      <span className="shrink-0 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[9px] font-bold text-blue-700">Locked</span>
                    </div>
                    <p className="mt-2 text-[10px] text-slate-500">
                      Window end: <span className="font-semibold text-slate-700">{last24hDefectSummary.generatedAtLabel}</span>
                    </p>
                  </div>

                  <div className="p-3 space-y-3">
                    {last24hDefectSummary.totalDefectOccurrences === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center">
                        <div className="text-xs font-semibold text-slate-600">No defects recorded in the last 24 hours</div>
                        <div className="mt-1 text-[10px] text-slate-400">Across Machine 1-4 hourly hotend inspections</div>
                      </div>
                    ) : (
                      <>
                        <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3">
                          <div className="text-[9px] font-extrabold uppercase tracking-[0.08em] text-amber-700">Top / Most Occurring</div>
                          <div className="mt-1 text-sm font-extrabold text-slate-900 leading-snug break-words">{last24hDefectSummary.top?.name}</div>
                          <div className="mt-1 flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center rounded bg-amber-100 border border-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                              {last24hDefectSummary.top?.count} occurrence{(last24hDefectSummary.top?.count ?? 0) === 1 ? '' : 's'}
                            </span>
                            <span className="text-[10px] text-slate-500">Total logged (24h): {last24hDefectSummary.totalDefectOccurrences}</span>
                          </div>
                          <div className="mt-2 grid grid-cols-3 gap-1.5 text-[10px]">
                            <div className="rounded border border-amber-200/70 bg-white/70 px-2 py-1.5">
                              <div className="text-[9px] font-bold uppercase tracking-[0.04em] text-slate-500">Machine</div>
                              <div className="mt-0.5 font-bold text-slate-800">M{last24hDefectSummary.top?.topMachineId}</div>
                            </div>
                            <div className="rounded border border-amber-200/70 bg-white/70 px-2 py-1.5">
                              <div className="text-[9px] font-bold uppercase tracking-[0.04em] text-slate-500">Section</div>
                              <div className="mt-0.5 font-bold text-slate-800">Sec {last24hDefectSummary.top?.topSection}</div>
                            </div>
                            <div className="rounded border border-amber-200/70 bg-white/70 px-2 py-1.5 min-w-0">
                              <div className="text-[9px] font-bold uppercase tracking-[0.04em] text-slate-500">Mould</div>
                              <div className="mt-0.5 font-bold text-slate-800 truncate" title={last24hDefectSummary.top?.topMould || '-'}>{last24hDefectSummary.top?.topMould || '-'}</div>
                            </div>
                          </div>
                        </div>

                        <div>
                          <div className="flex items-center justify-between gap-2 mb-1.5">
                            <div className="text-[10px] font-extrabold uppercase tracking-[0.06em] text-slate-600">Top recurring defects</div>
                            <div className="text-[10px] text-slate-400">All machines</div>
                          </div>
                          <div className="space-y-1.5">
                            {last24hDefectSummary.items.map((item, idx) => (
                              <div key={item.name + '-' + idx} className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className={'inline-flex h-4 min-w-4 items-center justify-center rounded px-1 text-[9px] font-extrabold ' + (idx === 0 ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-slate-200 text-slate-700')}>{idx + 1}</span>
                                      <span className="text-[11px] font-bold text-slate-800 truncate" title={item.name}>{item.name}</span>
                                    </div>
                                    <div className="mt-1 text-[10px] text-slate-500 leading-snug">
                                      Most at <span className="font-semibold text-slate-700">Machine {item.topMachineId}</span> · <span className="font-semibold text-slate-700">Sec {item.topSection}</span> · <span className="font-semibold text-slate-700">Mould {item.topMould || '-'}</span>
                                    </div>
                                  </div>
                                  <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-extrabold text-slate-700">{item.count}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </aside>
            </div>
          )}

          {activeTab === 'hot-end' && (
            <InspectionTable
              data={currentMachineData}
              sections={layout.sections}
              subCols={layout.subCols}
              defectGroups={defectGroups}
              defectsLoading={defectsLoading}
              date={currentMachineData.date}
              onMouldCheckChange={handleMouldCheckChange}
              onMouldFieldChange={handleMouldFieldChange}
              onHourChange={handleHourChange}
              getHourlyDefects={getRegisterHourlyDefects}
              setHourlyDefects={setRegisterHourlyDefects}
            />
          )}
        </div>
      </div>
    </div>
  );
};

export default ColdandHotEndInspectionReport;
