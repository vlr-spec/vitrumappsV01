import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Printer, Download, CalendarDays, ChevronDown, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { toast, Toaster } from 'sonner';
import { useERP } from '../../context/ERPContext';
import { useAuth, MODULES } from '../../context/AuthContext';
import { planningRepository } from '../../services/planningRepository';
import {
  qualityRepository,
  getQualityClientId,
  QualityHourlyStore,
  QualityShiftMap,
  QualityDayLoad,
  QualityDayHourly,
  QualityDailyRealtimeEvent,
  hasMeaningfulData,
} from '../../services/qualityRepository';
import type { QualityHourlyEntry as RepositoryQualityHourlyEntry } from '../../services/qualityRepository';
import { COMPANY_NAME, getReportHeaderLines } from '../../utils/reportHeader';
import { calculateTheoreticalBottles } from '../../utils/calculations';
import {
  groupDefectsByType,
  styleForDefectCategory,
  type DefectGroup,
} from '../../utils/defectCategories';
import QualityReport, { type QualityReportHandle } from './QualityReport';
import AllMachineReport from './AllMachineReport';
import DailyMcSpeedWeightReport from './DailyMcSpeedWeightReport';
import RePackingReport, { type RePackingExportData } from './numbering-SQC-QC-Hold';

// TYPE 3 packaging local fields; `without_name` / `sample` are persisted in
// hpr.hourly_production while `no_name_export` is kept aligned for compatibility.
type QualityHourlyEntry = RepositoryQualityHourlyEntry & {
  packing_category_3?: string[];
  packing_size_3?: string;
  cartons_3?: string;
  /** Persisted as `without_name` in DB; `no_name_export` stays in sync. */
  without_name?: boolean;
  no_name_export?: boolean;
  /** Mark TYPE 3 packaging on this row as Sample. */
  sample?: boolean;
};

// ═══════════════════════════════════════════════════════════════════════════
// Shift master — mirrors the production.shift_master table
// ═══════════════════════════════════════════════════════════════════════════
const DB_SHIFT_MASTER = [
  { shift_id: 1, shift_name: 'Shift 1', start_time: '09:00', end_time: '17:00', display_time: '9:00 AM – 5:00 PM' },
  { shift_id: 2, shift_name: 'Shift 2', start_time: '17:00', end_time: '01:00', display_time: '5:00 PM – 1:00 AM' },
  { shift_id: 3, shift_name: 'Shift 3', start_time: '01:00', end_time: '09:00', display_time: '1:00 AM – 9:00 AM' },
];

// ═══════════════════════════════════════════════════════════════════════════
// Machine master — gob_type determines F/M/R vs F/R weight columns
// (ERPContext machines provide live gob counts; these are the defaults)
// ═══════════════════════════════════════════════════════════════════════════
const DB_MACHINE_MASTER = [
  { machine_no: 1, gob_type: '3-gob' },
  { machine_no: 2, gob_type: '2-gob' },
  { machine_no: 3, gob_type: '2-gob' },
  { machine_no: 4, gob_type: '3-gob' },
];



// Defect category styles/grouping come from utils/defectCategories so every
// active database category (including `Other`) is handled identically across
// the Quality Monitor, Re-Packing forms and Reports.

// ═══════════════════════════════════════════════════════════════════════════
// 24 hourly slots keyed to shift_id
//
// Pack Type options are NOT hardcoded here: PackingMultiSelect loads every
// packaging_code from hpr.packaging_master through GET /api/production/packaging/
// so Packaging Master additions/deletions are reflected automatically.
// ═══════════════════════════════════════════════════════════════════════════
const PRODUCTION_TIMES: { time: string; shift_id: number }[] = [
  { time: '9:00 AM', shift_id: 1 }, { time: '10:00 AM', shift_id: 1 },
  { time: '11:00 AM', shift_id: 1 }, { time: '12:00 PM', shift_id: 1 },
  { time: '1:00 PM', shift_id: 1 }, { time: '2:00 PM', shift_id: 1 },
  { time: '3:00 PM', shift_id: 1 }, { time: '4:00 PM', shift_id: 1 },
  { time: '5:00 PM', shift_id: 2 }, { time: '6:00 PM', shift_id: 2 },
  { time: '7:00 PM', shift_id: 2 }, { time: '8:00 PM', shift_id: 2 },
  { time: '9:00 PM', shift_id: 2 }, { time: '10:00 PM', shift_id: 2 },
  { time: '11:00 PM', shift_id: 2 }, { time: '12:00 AM', shift_id: 2 },
  { time: '1:00 AM', shift_id: 3 }, { time: '2:00 AM', shift_id: 3 },
  { time: '3:00 AM', shift_id: 3 }, { time: '4:00 AM', shift_id: 3 },
  { time: '5:00 AM', shift_id: 3 }, { time: '6:00 AM', shift_id: 3 },
  { time: '7:00 AM', shift_id: 3 }, { time: '8:00 AM', shift_id: 3 },
];

const SHIFT_LABELS = ['Shift 1', 'Shift 2', 'Shift 3'];
const SHIFT_ROW_BG = ['#f4f8ff', '#f3fdf6', '#fffdf2'];
const SHIFT_CELL_BG = ['#eaf2ff', '#e8faf0', '#fffce8'];
// Subtle highlight shared by every row of one split group (the split segment
// plus its grouped hourly row). Distinct from all shift pastels and the
// QC-hold alert color.
const SPLIT_GROUP_BG = '#ffffde';const SHIFT_CELL_COLOR = ['#3b72cc', '#2d8a58', '#b07c1a'];
const SHIFT_BORDERS = ['#c7daff', '#b6efd1', '#f0dfa0'];

/** Which timeline column the manual split control was opened from. The split
 *  itself always creates the same single row structure; this only says which
 *  timeline's interval the operator sees and types the split point in. */
type SplitTimelineSource = 'packing' | 'production';

// ─── Manual Split Row helpers ────────────────────────────────────────────
// A split divides the interval the selected row DISPLAYS at a user-picked
// minute: the row keyed "11:00 AM" shows "10:00 - 11:00 AM", and splitting it
// at "10:25 AM" carves [10:00, 10:25] out of THAT hour — never the next hour.
// The split row is stored under its own end-time key ("10:25 AM" — the same
// canonical label format the backend already round-trips) and displayed as a
// range ("10:00 - 10:25 AM"). The selected hourly row keeps its label
// ("11:00 AM"); only its actual period shrinks from 10:00–11:00 to
// 10:25–11:00. Periods are derived from ordering: each row's period_start is
// the previous displayed row's time and period_end is its own time, so
// deleting the split restores the original period automatically and
// duration = end − start drives the efficiency calc.
const PRODUCTION_TIME_SET: Set<string> = new Set(PRODUCTION_TIMES.map((pt) => pt.time));

const parseTimeLabelToMinutes = (label: string): number | null => {
  const m = /^\s*(\d{1,2}):(\d{2})\s*([AaPp][Mm])\s*$/.exec(label);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const mins = parseInt(m[2], 10);
  const ap = m[3].toUpperCase();
  if (h < 1 || h > 12 || mins < 0 || mins > 59) return null;
  if (ap === 'AM') {
    if (h === 12) h = 0;
  } else {
    if (h !== 12) h += 12;
  }
  return h * 60 + mins;
};

/** Minutes since the 9 AM production-day start (9 AM = 0 … 8:59 AM next day). */
const toTimelineMinutes = (label: string): number | null => {
  const mins = parseTimeLabelToMinutes(label);
  if (mins === null) return null;
  const nineAM = 9 * 60;
  return mins < nineAM ? mins + 24 * 60 - nineAM : mins - nineAM;
};

const formatMinutesToLabel = (minsSinceMidnight: number): string => {
  const norm = ((minsSinceMidnight % 1440) + 1440) % 1440;
  const h24 = Math.floor(norm / 60);
  const mm = norm % 60;
  const ap = h24 < 12 ? 'AM' : 'PM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
};

/** "8:00 AM" + "9:00 AM" → "8:00 - 9:00 AM" (never show AM/PM on start; show AM/PM only on end). */
const formatIntervalDisplayLabel = (start: string, end: string): string => {
  const sm = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(start);
  const em = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(end);
  if (!sm || !em) return end;
  return `${sm[1]} - ${em[1]} ${em[2].toUpperCase()}`;
};

/** "10:00 AM" + "10:25 AM" → "10:00 - 10:25 AM" (suffix collapsed when shared). */
const formatSplitDisplayLabel = (parent: string, split: string): string => {
  return formatIntervalDisplayLabel(parent, split);
};

/** Aligns a split point to the row interval's timeline coordinate. The first
 *  row crosses the 9 AM production-day boundary (its slot is e.g. −60 → 0),
 *  while a clock value such as 8:30 AM normally maps to 1410. One day step in
 *  the needed direction puts both on the same scale. */
const alignSplitMinuteToInterval = (
  value: number,
  startMinutes: number,
  endMinutes: number,
): number => {
  if (value < startMinutes) return value + 24 * 60;
  if (value > endMinutes) return value - 24 * 60;
  return value;
};

/** Full production interval for one display row: previous displayed time → own time (first row = own − 1h). Prefers the entry's actual stored period when present. */
const getIntervalDisplayForKey = (
  orderedKeys: string[],
  key: string,
  entry?: QualityHourlyEntry,
): string => {
  const idx = orderedKeys.indexOf(key);
  let start: string | undefined = entry?.period_start || undefined;
  if (!start) {
    if (idx > 0) {
      start = orderedKeys[idx - 1];
    } else {
      const tOwn = parseTimeLabelToMinutes(key);
      start = tOwn !== null ? formatMinutesToLabel(tOwn - 60) : key;
    }
  }
  const end: string = entry?.period_end || key;
  if (start === end) {
    const tOwn = parseTimeLabelToMinutes(end);
    if (tOwn !== null) start = formatMinutesToLabel(tOwn - 60);
  }
  return formatIntervalDisplayLabel(start, end);
};

const isSplitKey = (key: string): boolean => !PRODUCTION_TIME_SET.has(key);

/** Next canonical hourly production slot after the given row key (evaluated by
 *  chronological timeline). Used for + visibility: show + only when this slot has
 *  no entry. Returns null when there is no next hourly slot in the same day. */
const getNextHourlySlot = (time: string): string | null => {
  const t = toOrderedTimelineMinutes(time);
  if (t === null) return null;
  let next: { time: string; t: number } | null = null;
  for (const pt of PRODUCTION_TIMES) {
    const tt = toOrderedTimelineMinutes(pt.time);
    if (tt === null || tt <= t) continue;
    if (!next || tt < next.t) next = { time: pt.time, t: tt };
  }
  return next?.time ?? null;
};

/** A split row that belongs to the carry-in hour before the 9 AM production
 *  day start (e.g. 8:30 AM carved out of the first 9:00 AM row). These rows
 *  sit at the TOP of the table, before 9:00 AM — not after the final 8:00 AM
 *  row — so their chronological position needs one 24-hour step back. */
const isPreDayStartSplitKey = (key: string): boolean => {
  if (!isSplitKey(key)) return false;
  const mins = parseTimeLabelToMinutes(key);
  return mins !== null && mins < 9 * 60;
};

/** Timeline position used for ordering/timeline math. Manual split rows before
 *  9 AM are shifted one day back so they precede the first hourly 9 AM row. */
const toOrderedTimelineMinutes = (label: string): number | null => {
  const t = toTimelineMinutes(label);
  if (t === null) return null;
  return isPreDayStartSplitKey(label) ? t - 24 * 60 : t;
};

/** Timeline minute value for a pre-9 AM clock label (8:00 AM → −60). Used only
 *  for the first row when it is a split row from the carry-in hour. */
const toPreNineTimelineMinutes = (label: string): number | null => {
  const mins = parseTimeLabelToMinutes(label);
  return mins === null ? null : mins - 9 * 60;
};

/** Start of a row's displayed period (previous displayed key; the first row
 *  spans the hour ending at its own time), preferring the entry's stored
 *  period_start — the exact bounds the Time column already shows. */
const getPeriodStartForKey = (
  orderedKeys: string[],
  key: string,
  entry?: QualityHourlyEntry,
): string | null => {
  if (entry?.period_start) return entry.period_start;
  const idx = orderedKeys.indexOf(key);
  if (idx > 0) return orderedKeys[idx - 1];
  if (idx === 0) {
    const tOwn = parseTimeLabelToMinutes(key);
    return tOwn !== null ? formatMinutesToLabel(tOwn - 60) : null;
  }
  return null;
};

/** True when the row's displayed period [start, own) can host a split point. */
const canSplitHour = (orderedKeys: string[], key: string, entry?: QualityHourlyEntry): boolean => {
  if (isSplitKey(key)) return false;
  const start = getPeriodStartForKey(orderedKeys, key, entry);
  if (!start) return false;
  const tStart = toTimelineMinutes(start);
  const tEnd = toTimelineMinutes(key);
  return tStart !== null && tEnd !== null && tStart < tEnd;
};

/** All display keys in chronological (production-timeline) order. */
const getOrderedDisplayKeys = (rows: Record<string, QualityHourlyEntry | undefined>): string[] => {
  const keys = new Set<string>(PRODUCTION_TIMES.map((pt) => pt.time));
  for (const k of Object.keys(rows ?? {})) keys.add(k);
  const list = [...keys];
  list.sort((a, b) => {
    const ta = toOrderedTimelineMinutes(a);
    const tb = toOrderedTimelineMinutes(b);
    if (ta === null && tb === null) return a.localeCompare(b);
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta - tb;
  });
  return list;
};

/** Duration in hours of one display row: (own − previous) / 60, else 1. */
const getDurationHoursForKey = (orderedKeys: string[], key: string): number => {
  const idx = orderedKeys.indexOf(key);
  if (idx <= 0) return 1;
  const prev = orderedKeys[idx - 1];
  const tPrev = toTimelineMinutes(prev);
  const tOwn = toTimelineMinutes(key);
  if (tPrev === null || tOwn === null) return 1;
  const diff = tOwn - tPrev;
  if (diff <= 0 || diff > 12 * 60) return 1;
  return diff / 60;
};

/**
 * Duration from a row's own stored period (period_end − period_start).
 * Falls back to the ordering-derived value when the stored period is absent
 * or unparsable, so hourly rows without splits keep their exact existing result.
 */
const durationHoursFromEntry = (
  entry: QualityHourlyEntry | undefined,
  fallbackHours: number,
): number => {
  const s = entry?.period_start ? toTimelineMinutes(entry.period_start) : null;
  const e = entry?.period_end ? toTimelineMinutes(entry.period_end) : null;
  if (s !== null && e !== null) {
    const diff = e - s;
    if (diff > 0 && diff <= 12 * 60) return diff / 60;
  }
  return fallbackHours;
};

/**
 * Writes explicit period_start / period_end onto every row of one machine map
 * from chronological ordering (previous displayed time → own time; the day's
 * first row spans the hour ending at its own time). Returns a new map, reusing
 * unchanged row objects so memoized rows skip re-rendering. Deleting a split
 * therefore restores the next hourly row's original period automatically.
 */
const stampSplitPeriods = (
  byTime: Record<string, QualityHourlyEntry>,
): Record<string, QualityHourlyEntry> => {
  const keys = getOrderedDisplayKeys(byTime);
  const out: Record<string, QualityHourlyEntry> = {};
  keys.forEach((k, i) => {
    const e = byTime[k];
    if (!e) return;
    let start: string;
    if (i <= 0) {
      // A split row from the pre-9 AM carry-in hour keeps the parent period
      // start it was created with (e.g. 8:00 AM). Without this, the first-row
      // fallback (own time − 1h) would give the split a one-hour span and
      // overlap the 9 AM row.
      if (isPreDayStartSplitKey(k) && e.period_start) {
        start = e.period_start;
      } else {
        const tOwn = parseTimeLabelToMinutes(k);
        start = tOwn !== null ? formatMinutesToLabel(tOwn - 60) : k;
      }
    } else {
      start = keys[i - 1];
    }
    if (e.period_start === start && e.period_end === k) {
      out[k] = e;
    } else {
      out[k] = { ...e, period_start: start, period_end: k };
    }
  });
  return out;
};

const C = {
  border: '#e2e8f0',
  headerBg: '#f8fafc',
  headerText: '#1e293b',
  textMain: '#1e293b',
  textMuted: '#64748b',
  white: '#ffffff',
};

// ═══════════════════════════════════════════════════════════════════════════
// Checkbox save only — no auto-save in the Quality Module. Data reaches the
// database exclusively through a row's checkbox (single-row save + lock).
// There is no Save button; checking a row saves that row via the backend API.
// ═══════════════════════════════════════════════════════════════════════════

/** Lifecycle of the manual-save indicator shown in the save bar. */
type ManualSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * The only fields a save response is allowed to change on an existing row.
 * Used to detect "nothing actually changed" so an unchanged row keeps its
 * object identity and the memoized row component does not re-render.
 * split_group_id is included so a group attached at save time (the hourly row
 * following a split inherits its split's group) is merged back verbatim.
 */
const MERGED_ROW_FIELDS = ['entry_id', 'report_id', 'job_id', 'bottle_id', 'split_group_id'] as const;

const MANUAL_SAVE_STATUS_VIEW: Record<ManualSaveStatus, { label: string; color: string }> = {
  idle: { label: '', color: '#94a3b8' },
  saving: { label: 'Saving...', color: '#2563eb' },
  saved: { label: 'Saved', color: '#15803d' },
  error: { label: 'Save failed', color: '#b91c1c' },
};

// ─── NumInput ──────────────────────────────────────────────────────────────
const NumInput: React.FC<{ value: string; onChange: (v: string) => void; disabled?: boolean }> = ({ value, onChange, disabled = false }) => {
  // ArrowUp / ArrowDown are the native step keys of <input type="number">: the
  // browser silently changes the value (and fires onChange) with no typing at
  // all. A production cell must only ever change by typing, so both keys are
  // swallowed here and the value is left exactly as entered.
  const blockArrowStep = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') e.preventDefault();
  };

  return (
    <input
      type="number"
      min="0"
      value={value}
      disabled={disabled}
      onKeyDown={blockArrowStep}
      onChange={(e) => onChange(e.target.value)}
      style={{
        width: '100%',
        padding: '3px 4px',
        fontSize: '12px',
        color: value ? C.textMain : '#94a3b8',
        backgroundColor: 'transparent',
        border: '1px solid transparent',
        borderRadius: '4px',
        outline: 'none',
        textAlign: 'center',
        transition: 'border-color 0.15s',
        MozAppearance: 'textfield',
        cursor: disabled ? 'not-allowed' : undefined,
        opacity: disabled ? 0.6 : 1,
      } as React.CSSProperties}
      onFocus={(e) => { e.currentTarget.style.borderColor = '#2563eb'; }}
      onBlur={(e) => { e.currentTarget.style.borderColor = 'transparent'; }}
    />
  );
};

// ─── EffBadge ──────────────────────────────────────────────────────────────
const EffBadge: React.FC<{ val: string }> = ({ val }) => {
  if (val === '' || val === null || val === undefined) return null;
  const n = parseFloat(val);
  if (Number.isNaN(n)) return null;
  const color = n >= 90 ? '#15803d' : n >= 80 ? '#b45309' : '#dc2626';
  const bg = n >= 90 ? '#f0fdf4' : n >= 80 ? '#fffbeb' : '#fff1f2';
  const border = n >= 90 ? '#bbf7d0' : n >= 80 ? '#fde68a' : '#fecaca';
  const text = n === 0 ? '0%' : `${val}%`;
  return (
    <span
      style={{
        display: 'inline-block',
        backgroundColor: bg,
        color,
        border: `1px solid ${border}`,
        borderRadius: '4px',
        padding: '1px 6px',
        fontSize: '11.5px',
        fontWeight: 600,
      }}
    >
      {text}
    </span>
  );
};

// ─── DefectDropdown ────────────────────────────────────────────────────────
const DefectDropdown: React.FC<{
  selected: string[];
  onChange: (v: string[]) => void;
  defectGroups: DefectGroup[];
  isLoading?: boolean;
  disabled?: boolean;
}> = ({ selected, onChange, defectGroups, isLoading = false, disabled = false }) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const ref = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const toggle = (item: string) => {
    if (disabled) return;
    onChange(selected.includes(item) ? selected.filter((x) => x !== item) : [...selected, item]);
  };

  const q = search.toLowerCase();
  const filtered = defectGroups.map((g) => ({
    ...g,
    items: g.items.filter((d) => d.toLowerCase().includes(q)),
  })).filter((g) => g.items.length > 0);

  const MAX_TAGS = 2;
  const visible = selected.slice(0, MAX_TAGS);
  const extra = selected.length - MAX_TAGS;

  return (
    <div ref={ref} style={{ position: 'relative', minWidth: '180px' }}>
      <div
        onClick={() => { if (!disabled) setOpen((o) => !o); }}
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '3px',
          minHeight: '30px',
          padding: '3px 6px',
          border: `1px solid ${open ? '#2563eb' : '#e2e8f0'}`,
          borderRadius: '5px',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          backgroundColor: '#ffffff',
          boxShadow: open ? '0 0 0 2px #dbeafe' : 'none',
          transition: 'border-color 0.15s',
        }}
      >
        {selected.length === 0 ? (
          <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
            {isLoading ? 'Loading defects...' : 'Select defects'}
          </span>
        ) : (
          <>
            {visible.map((d) => {
              const grp = defectGroups.find((g) => g.items.includes(d))?.group;
              const s = styleForDefectCategory(grp);
              return (
                <span
                  key={d}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '3px',
                    backgroundColor: s.bg,
                    color: s.color,
                    border: `1px solid ${s.border}`,
                    borderRadius: '3px',
                    padding: '1px 5px',
                    fontSize: '10.5px',
                    fontWeight: 500,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {d}
                  <span
                    onMouseDown={(e) => { e.stopPropagation(); toggle(d); }}
                    style={{ cursor: 'pointer', lineHeight: 1, opacity: 0.7, fontSize: '11px' }}
                  >
                    ×
                  </span>
                </span>
              );
            })}
            {extra > 0 && (
              <span
                style={{
                  fontSize: '10.5px',
                  color: '#2563eb',
                  fontWeight: 600,
                  backgroundColor: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: '3px',
                  padding: '1px 6px',
                  whiteSpace: 'nowrap',
                }}
              >
                +{extra} more
              </span>
            )}
          </>
        )}
        <span style={{ marginLeft: 'auto', color: '#94a3b8', fontSize: '10px', paddingLeft: '4px' }}>▾</span>
      </div>

      {open && (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            zIndex: 999,
            backgroundColor: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '7px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.12)',
            width: '300px',
            maxHeight: '360px',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div style={{ padding: '8px 10px', borderBottom: '1px solid #f1f5f9' }}>
            <input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search defects..."
              style={{
                width: '100%',
                padding: '5px 8px',
                fontSize: '12px',
                border: '1px solid #e2e8f0',
                borderRadius: '5px',
                outline: 'none',
                color: '#1e293b',
                boxSizing: 'border-box',
              }}
            />
          </div>
          <div style={{ overflowY: 'auto', flex: 1 }}>
            {filtered.length === 0 && (
              <div style={{ padding: '14px', textAlign: 'center', fontSize: '12px', color: '#94a3b8' }}>
                {isLoading ? 'Loading defects...' : 'No defects found'}
              </div>
            )}
            {filtered.map((g) => {
              const s = styleForDefectCategory(g.group);
              return (
                <div key={g.group}>
                  <div
                    style={{
                      padding: '5px 10px 3px',
                      fontSize: '10px',
                      fontWeight: 700,
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      color: s.color,
                      backgroundColor: s.bg,
                      borderTop: `1px solid ${s.border}`,
                      position: 'sticky',
                      top: 0,
                    }}
                  >
                    {g.group} · {g.items.length}
                  </div>
                  {g.items.map((item) => {
                    const checked = selected.includes(item);
                    return (
                      <label
                        key={item}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '5px 12px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          color: '#1e293b',
                          backgroundColor: checked ? '#f8faff' : 'transparent',
                          transition: 'background-color 0.1s',
                        }}
                        onMouseEnter={(e) => { if (!checked) e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = checked ? '#f8faff' : 'transparent'; }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggle(item)}
                          style={{ accentColor: '#2563eb', width: '13px', height: '13px', flexShrink: 0 }}
                        />
                        {item}
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {selected.length > 0 && (
            <div
              style={{
                padding: '6px 10px',
                borderTop: '1px solid #f1f5f9',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <span style={{ fontSize: '11.5px', color: '#64748b' }}>{selected.length} selected</span>
              <button
                onMouseDown={(e) => { e.preventDefault(); onChange([]); }}
                style={{ fontSize: '11.5px', color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer', padding: '0' }}
              >
                Clear all
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ─── Shared Pack Type options (hpr.packaging_master) ────────────────────────
// Every hourly row renders its own PackingMultiSelect, so the packaging_code
// list is fetched ONCE and shared by all of them instead of one HTTP request
// per row. loadPackOptions() deduplicates concurrent callers (and retries a
// failed load on the next mount); fetchPackOptions() always hits the API so a
// panel open reflects Packaging Master additions/deletions immediately. A
// failed request keeps the last known list rather than clearing it.
let packOptionsStore: string[] = [];
let packOptionsLoad: Promise<void> | null = null;
const packOptionsListeners = new Set<(codes: string[]) => void>();

const publishPackOptions = (codes: string[]) => {
  packOptionsStore = codes;
  packOptionsListeners.forEach((notify) => notify(codes));
};

const fetchPackOptions = async (): Promise<void> => {
  const result = await planningRepository.getPackagingMasters();
  if (!result.ok) return;
  publishPackOptions(result.rows.map((row) => row.packaging_code).filter((code) => code.length > 0));
};

/** Loads the list once for every row on screen; concurrent callers share one request. */
const loadPackOptions = (): Promise<void> => {
  if (!packOptionsLoad) {
    packOptionsLoad = fetchPackOptions()
      .catch(() => undefined)
      .then(() => {
        packOptionsLoad = null;
      });
  }
  return packOptionsLoad;
};

// ─── PackingMultiSelect ────────────────────────────────────────────────────
const PackingMultiSelect: React.FC<{ selected: string[]; onChange: (v: string[]) => void; disabled?: boolean }> = ({ selected: rawSelected, onChange, disabled = false }) => {
  const selected = Array.isArray(rawSelected) ? rawSelected : [];
  const [open, setOpen] = useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  // Options come straight from hpr.packaging_master via GET
  // /api/production/packaging/ -- never a hardcoded list -- and every row
  // subscribes to the single shared load above.
  const [packOptions, setPackOptions] = useState<string[]>(packOptionsStore);
  useEffect(() => {
    const listener = (codes: string[]) => setPackOptions(codes);
    packOptionsListeners.add(listener);
    void loadPackOptions();
    return () => {
      packOptionsListeners.delete(listener);
    };
  }, []);
  useEffect(() => {
    if (open) void loadPackOptions();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  const toggle = (item: string) => {
    if (disabled) return;
    onChange(selected.includes(item) ? selected.filter((x) => x !== item) : [...selected, item]);
  };

  const label = selected.length === 0 ? '—' : selected.length === 1 ? selected[0] : `${selected[0]} +${selected.length - 1}`;
  const hasVal = selected.length > 0;

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <div
        onClick={() => { if (!disabled) setOpen((o) => !o); }}
        style={{
          padding: '3px 5px',
          fontSize: '11px',
          fontWeight: hasVal ? 600 : 400,
          color: hasVal ? '#2563eb' : '#94a3b8',
          backgroundColor: hasVal ? '#dbeafe' : 'transparent',
          border: `1px solid ${open ? '#2563eb' : hasVal ? '#bfdbfe' : '#e2e8f0'}`,
          borderRadius: '4px',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          minWidth: '34px',
          userSelect: 'none',
        }}
      >
        {label}
      </div>
      {open && (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 3px)',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 999,
            backgroundColor: '#fff',
            border: '1px solid #e2e8f0',
            borderRadius: '6px',
            boxShadow: '0 6px 20px rgba(0,0,0,0.1)',
            minWidth: '90px',
            overflow: 'hidden',
          }}
        >
          {packOptions.map((opt) => {
            const checked = selected.includes(opt);
            return (
              <label
                key={opt}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '6px 10px',
                  fontSize: '12px',
                  color: '#1e293b',
                  cursor: 'pointer',
                  backgroundColor: checked ? '#f0f5ff' : 'transparent',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggle(opt)}
                  style={{ accentColor: '#2563eb', width: '13px', height: '13px', flexShrink: 0 }}
                />
                {opt}
              </label>
            );
          })}
          {selected.length > 0 && (
            <div style={{ borderTop: '1px solid #f1f5f9', padding: '5px 10px', textAlign: 'right' }}>
              <button
                onMouseDown={(e) => { e.preventDefault(); onChange([]); }}
                style={{ fontSize: '11px', color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer' }}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ─── Helpers ───────────────────────────────────────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toDisplay = (d: Date) => `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;
/** Parses a native date-input value (YYYY-MM-DD) as a local calendar day. */
const fromIso = (iso: string): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
};

const addDaysIso = (iso: string, delta: number): string => {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + delta);
  return toIso(d);
};

// ═══════════════════════════════════════════════════════════════════════════
// Layer Out Time — per-shift adjustment of the shift's final hourly row.
// The value is applied to the timeline calculated from the original hourly
// keys, so changing it always starts from the original schedule (never from a
// previously adjusted one). Persisting it needs no dedicated storage: the
// intervals the save stamps onto every row (period_start / period_end) carry
// the adjusted duration, the backend embeds that duration into the row's own
// production_time timestamp, and the next load rebuilds these inputs from the
// periods returned for the saved rows (layerOutInputsFromSavedPeriods) — so
// Save → Refresh → Reload keeps every entered value and the carried-over
// previous day's Shift 3 value. In-session values always win over that rebuild
// (layerOutTouchedRef), as unsaved edits must never be clobbered.
// ═══════════════════════════════════════════════════════════════════════════
const LAYER_OUT_MIN_MINUTES = 0;
const LAYER_OUT_MAX_MINUTES = 119;

/** Last hourly entry (its key is the period END) of every shift. */
const SHIFT_LAST_HOURLY_KEY: Record<number, string> = {
  1: '4:00 PM',
  2: '12:00 AM',
  3: '8:00 AM',
};

const SHIFT_BY_LAST_HOURLY_KEY: Record<string, number> = {
  '4:00 PM': 1,
  '12:00 AM': 2,
  '8:00 AM': 3,
};

type LayerOutInputStore = Record<string, Record<string, Record<string, string>>>;
type LayerOutValueMap = Record<number, number>;

interface LayerOutSlot {
  start: string;
  end: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
}

const parseLayerOutInput = (raw: string | undefined | null): { value: number; error: string } => {
  const text = String(raw ?? '').trim();
  if (text === '') return { value: 0, error: '' };
  if (!/^\d+$/.test(text)) {
    return {
      value: 0,
      error: 'Negative values are not allowed.',
    };
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n < LAYER_OUT_MIN_MINUTES || n > LAYER_OUT_MAX_MINUTES) {
    return { value: 0, error: '0 - 119 mins.' };
  }
  return { value: n, error: '' };
};

const layerOutValuesForDateMachine = (
  inputs: LayerOutInputStore,
  date: string,
  machineKey: string,
): LayerOutValueMap => {
  const byShift = inputs[date]?.[machineKey] ?? {};
  const out: LayerOutValueMap = {};
  for (const shiftId of [1, 2, 3]) {
    out[shiftId] = parseLayerOutInput(byShift[String(shiftId)]).value;
  }
  return out;
};

/** Formats a production-timeline minute value (9 AM = 0) as a clock label. */
const formatTimelineMinutes = (mins: number): string =>
  formatMinutesToLabel(mins + 9 * 60);

/**
 * The ONE reusable timeline calculation. Starting from the ORIGINAL ordered
 * hourly/split keys it produces each row's actual [start, end] window:
 *
 *  - every row starts exactly when the previous row ends,
 *  - a shift-ending row lasts the entered Layer Out minutes (0 = normal hour),
 *  - the next shift's first row starts at that adjusted end,
 *  - the previous production day's third-shift adjustment is carried into this
 *    day's first row (``carryInStartMinutes``),
 *  - a large layer-out value (up to 119 min) may cross its own hour label but is
 *    clamped before the next key so no invalid/overlapping interval is created.
 */
const buildLayerOutTimeline = (
  orderedKeys: string[],
  layerOut: LayerOutValueMap,
  carryInStartMinutes: number | null,
  rows?: Record<string, QualityHourlyEntry | undefined>,
): Record<string, LayerOutSlot> => {
  const out: Record<string, LayerOutSlot> = {};
  if (orderedKeys.length === 0) return out;

  const firstKey = orderedKeys[0];
  const firstIsPreDaySplit = isPreDayStartSplitKey(firstKey);
  const firstKeyMinutes = toOrderedTimelineMinutes(firstKey);
  // A pre-9 AM split row is already ordered before 9 AM, so the whole timeline
  // stays in that (optionally negative) coordinate space. Otherwise keep the
  // existing carry-in day shift.
  const dayOffset =
    !firstIsPreDaySplit &&
    carryInStartMinutes !== null &&
    firstKeyMinutes !== null &&
    carryInStartMinutes > firstKeyMinutes
      ? 24 * 60
      : 0;

  let previousEnd: number | null = carryInStartMinutes;
  orderedKeys.forEach((key, index) => {
    const keyMinutes = toOrderedTimelineMinutes(key);
    if (keyMinutes === null) {
      const fallback = previousEnd ?? 0;
      out[key] = {
        start: key,
        end: key,
        startMinutes: fallback,
        endMinutes: fallback,
        durationMinutes: 0,
      };
      previousEnd = fallback;
      return;
    }

    const endPosition = keyMinutes + dayOffset;
    let startPosition: number;
    if (index === 0) {
      if (firstIsPreDaySplit) {
        // The split row's stored period_start is the parent row's original
        // start (e.g. 8:00 AM), not one hour before the split point.
        const firstRow = rows?.[key];
        const explicitStart = firstRow?.period_start
          ? toPreNineTimelineMinutes(firstRow.period_start)
          : null;
        startPosition = explicitStart ?? endPosition - 60;
      } else {
        startPosition = previousEnd !== null ? previousEnd : endPosition - 60;
      }
    } else {
      startPosition = previousEnd as number;
    }

    let end = endPosition;
    const shiftId = SHIFT_BY_LAST_HOURLY_KEY[key];
    if (shiftId) {
      const layerMinutes = Math.max(
        LAYER_OUT_MIN_MINUTES,
        Math.min(LAYER_OUT_MAX_MINUTES, layerOut[shiftId] ?? 0),
      );
      if (layerMinutes > 0) {
        end = startPosition + layerMinutes;
        // Never run into the next row's own time key. In the normal schedule
        // LAYER_OUT_MAX_MINUTES keeps the end just before that key; this guard
        // only matters when a manual split sits after the shift-ending key.
        if (index + 1 < orderedKeys.length) {
          const nextMinutes = toTimelineMinutes(orderedKeys[index + 1]);
          if (nextMinutes !== null) {
            const nextPosition = nextMinutes + dayOffset;
            if (nextPosition <= end) {
              end = Math.max(startPosition, nextPosition - 1);
            }
          }
        }
      }
    }

    const durationMinutes = Math.max(0, end - startPosition);
    out[key] = {
      start: formatTimelineMinutes(startPosition),
      end: formatTimelineMinutes(end),
      startMinutes: startPosition,
      endMinutes: end,
      durationMinutes,
    };
    previousEnd = end;
  });

  return out;
};

/**
 * Carry-over from the previous production day's third shift. Only the previous
 * day's Layer Out value affects this day, and its first row always ends at the
 * next 9 AM key, so the previous day's final end can be calculated without
 * recursing through older days. Month/year boundaries are normal calendar
 * arithmetic.
 */
const layerOutCarryInStartMinutes = (
  date: string,
  machineKey: string,
  store: Record<string, Record<string, Record<string, QualityHourlyEntry>>>,
  inputs: LayerOutInputStore,
): number | null => {
  const previousDate = addDaysIso(date, -1);
  const previousLayerOut = layerOutValuesForDateMachine(inputs, previousDate, machineKey);
  const previousLastShiftLayerOut = previousLayerOut[3] ?? 0;
  if (previousLastShiftLayerOut <= 0) return null;

  const previousRows = store[previousDate]?.[machineKey] ?? {};
  const previousKeys = getOrderedDisplayKeys(previousRows);
  const previousSlots = buildLayerOutTimeline(previousKeys, previousLayerOut, null, previousRows);
  const lastKey = previousKeys[previousKeys.length - 1];
  const lastSlot = lastKey ? previousSlots[lastKey] : undefined;
  if (lastSlot) return lastSlot.endMinutes;

  const fallbackStart = toTimelineMinutes('7:00 AM');
  return (fallbackStart ?? 0) + previousLastShiftLayerOut;
};

const buildLayerOutTimelineForDateMachine = (
  date: string,
  machineKey: string,
  store: Record<string, Record<string, Record<string, QualityHourlyEntry>>>,
  inputs: LayerOutInputStore,
): { orderedKeys: string[]; slots: Record<string, LayerOutSlot> } => {
  const rows = store[date]?.[machineKey] ?? {};
  const orderedKeys = getOrderedDisplayKeys(rows);
  const layerOut = layerOutValuesForDateMachine(inputs, date, machineKey);
  const carryIn = layerOutCarryInStartMinutes(date, machineKey, store, inputs);
  return { orderedKeys, slots: buildLayerOutTimeline(orderedKeys, layerOut, carryIn, rows) };
};

interface ProductionTimeSlot {
  start: string;
  end: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
}

// 7:00 AM represented in the 9 AM-based timeline (see toTimelineMinutes).
const PRODUCTION_DAY_START_MINUTES = toTimelineMinutes('7:00 AM') ?? 0;

/** Wraps a timeline minute value into one 24-hour day (0…1439). */
const normaliseDayMinutes = (minutes: number): number =>
  ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);

/**
 * Production Timeline — the Packing Timeline shifted back by the Lehr Out minutes
 * that apply to each boundary:
 *
 *   Production Start = Packing Start − applicable Lehr Out
 *   Production End   = Packing End   − applicable Lehr Out
 *
 * Within a shift the applicable Lehr Out is the one that was in effect when
 * the shift began (the previous shift's value, or the previous production
 * day's third-shift carry-in for the first shift), so the offset stays
 * constant. It changes only at a shift-ending row: that row's START still uses
 * the previous value, while its END uses its own shift's Lehr Out — exactly
 * the transition rule from the reference report. The next shift then continues
 * with the new value.
 *
 * The first row inherits the previous day's third-shift Lehr Out (or the
 * normal 60-minute interval when none was recorded), which makes Production
 * Time begin at 7:00 AM. Every row starts where the previous row ended, so the
 * timeline stays continuous across shifts and midnight, and the complete
 * production day is exactly 1,440 minutes (7:00 AM → 7:00 AM next day).
 */
const buildProductionTimeline = (
  orderedKeys: string[],
  timelineSlots: Record<string, LayerOutSlot>,
  shiftIdxByKey: Record<string, number>,
  layerOut: LayerOutValueMap,
): Record<string, ProductionTimeSlot> => {
  const out: Record<string, ProductionTimeSlot> = {};
  if (orderedKeys.length === 0) return out;

  // Offset in effect at the very first boundary: how far the first packing
  // start sits after 7:00 AM (the previous day's third-shift Lehr Out).
  let delayMinutes = 60;
  const firstSlot = timelineSlots[orderedKeys[0]];
  if (firstSlot) {
    const carryIn = normaliseDayMinutes(
      firstSlot.startMinutes - PRODUCTION_DAY_START_MINUTES,
    );
    if (carryIn >= LAYER_OUT_MIN_MINUTES && carryIn <= LAYER_OUT_MAX_MINUTES) {
      delayMinutes = carryIn;
    }
  }

  let previousEnd: number | null = null;
  orderedKeys.forEach((key) => {
    const slot = timelineSlots[key];
    if (!slot) {
      const fallback = previousEnd ?? PRODUCTION_DAY_START_MINUTES;
      out[key] = {
        start: formatTimelineMinutes(fallback),
        end: formatTimelineMinutes(fallback),
        startMinutes: fallback,
        endMinutes: fallback,
        durationMinutes: 0,
      };
      previousEnd = fallback;
      return;
    }

    const startMinutes = previousEnd !== null
      ? previousEnd
      : slot.startMinutes - delayMinutes;

    // At a shift transition the START boundary keeps the previous shift's
    // Lehr Out (delayMinutes); the END boundary switches to this shift's own
    // Lehr Out. A blank/zero Lehr Out means the normal one-hour final row.
    // The shift-ending row is identified by its own canonical key, so split
    // rows and missing neighbour keys can never shift the transition point.
    const shiftIdx = shiftIdxByKey[key] ?? 0;
    const isLastOfShift = key === SHIFT_LAST_HOURLY_KEY[shiftIdx + 1];
    if (isLastOfShift) {
      const shiftLayerOut = layerOut[shiftIdx + 1] ?? 0;
      delayMinutes = shiftLayerOut > 0 ? shiftLayerOut : 60;
    }

    const endMinutes = slot.endMinutes - delayMinutes;
    out[key] = {
      start: formatTimelineMinutes(startMinutes),
      end: formatTimelineMinutes(endMinutes),
      startMinutes,
      endMinutes,
      durationMinutes: Math.max(0, endMinutes - startMinutes),
    };
    previousEnd = endMinutes;
  });

  return out;
};

/** Full production interval label. The start time never carries AM/PM; the
 *  end time always does, matching the Packing Timeline format. Period changes
 *  across noon/midnight therefore read e.g. "11:12 - 12:12 PM". */
const formatProductionIntervalLabel = (start: string, end: string): string => {
  const sm = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(start);
  const em = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(end);
  if (!sm || !em) return `${start} - ${end}`;
  return `${sm[1]} - ${em[1]} ${em[2].toUpperCase()}`;
};

/**
 * A saved row's real period duration (minutes) read back from the period
 * labels the backend re-emits for it (period_start / period_end — derived from
 * the duration the save embedded into the row's production_time timestamp).
 * Null when the row carries no usable period. Labels that straddle midnight
 * or the 9 AM day start are repaired by one production-day forward step, the
 * same rule the save-side duration extraction uses.
 */
const layerOutDurationFromPeriod = (entry?: QualityHourlyEntry): number | null => {
  if (!entry?.period_start || !entry?.period_end) return null;
  const start = toTimelineMinutes(entry.period_start);
  const end = toTimelineMinutes(entry.period_end);
  if (start === null || end === null) return null;
  let diff = end - start;
  if (diff <= 0) diff += 24 * 60;
  if (diff <= 0 || diff >= 24 * 60) return null;
  return diff;
};

/**
 * Rebuilds persisted Layer Out state from the periods the backend returned
 * for a machine's loaded rows — the load-time counterpart of
 * layerOutCarryInStartMinutes / buildLayerOutTimeline:
 *
 *  - perShift: each shift's saved Layer Out value, read from its shift-ending
 *    row (4 PM / 12 AM / 8 AM). The row's real period duration IS the value;
 *    a row that covers exactly the default hour (previous key → own key,
 *    including rows where a following split shortens that default) means "no
 *    adjustment" and yields none. Durations beyond one Layer Out range are
 *    ignored — they can only come from missing rows, never an entry.
 *  - carryMinutes: the previous production day's third-shift end, read from
 *    this day's FIRST row (its start label is exactly where the previous
 *    day's final row stopped; the previous day's 8 AM row runs from its 7 AM
 *    key, so the adjustment is start − 7:00 AM). Values 0 and 60 both mean
 *    "the previous hour ended exactly at the 8 AM key" and are equivalent on
 *    every render — neither is reported.
 *
 * Rows that still show a period derived only from ordering (never saved with
 * a real interval) carry no signal: absent values leave the session inputs
 * untouched, so this rebuild can only ADD persisted knowledge, never drop
 * it (unsaved session values would be lost on a reload with any implementation,
 * exactly like unsaved cell edits).
 */
const layerOutInputsFromSavedPeriods = (
  rows: Record<string, QualityHourlyEntry>,
): { perShift: Record<number, number>; carryMinutes: number | null } => {
  const perShift: Record<number, number> = {};
  const orderedKeys = getOrderedDisplayKeys(rows);
  const zeroSlots = buildLayerOutTimeline(orderedKeys, { 1: 0, 2: 0, 3: 0 }, null, rows);

  for (const [lastKey, shiftId] of Object.entries(SHIFT_BY_LAST_HOURLY_KEY)) {
    if (!rows[lastKey]) continue;
    const diff = layerOutDurationFromPeriod(rows[lastKey]);
    if (diff === null) continue;
    const defaultDuration = zeroSlots[lastKey]?.durationMinutes ?? 60;
    if (diff === defaultDuration || diff > LAYER_OUT_MAX_MINUTES) continue;
    perShift[shiftId] = diff;
  }

  let carryMinutes: number | null = null;
  const firstKey = orderedKeys[0];
  const firstRow = firstKey ? rows[firstKey] : undefined;
  if (firstRow?.period_start) {
    const pos = toTimelineMinutes(firstRow.period_start);
    const base = toTimelineMinutes('7:00 AM');
    if (pos !== null && base !== null) {
      const carry = ((pos - base) % (24 * 60) + 24 * 60) % (24 * 60);
      if (carry >= 1 && carry <= LAYER_OUT_MAX_MINUTES) {
        carryMinutes = carry;
      }
    }
  }
  return { perShift, carryMinutes };
};

const hasMonitorData = (e?: QualityHourlyEntry | null): boolean =>
  hasMeaningfulData(e)
  || (e?.packing_category_2?.length ?? 0) > 0
  || !!e?.packing_size_2
  || !!e?.cartons_2
  || (e?.packing_category_3?.length ?? 0) > 0
  || !!e?.packing_size_3
  || !!e?.cartons_3;

/**
 * Bottles produced by one packaging group. Returns null when that group has no
 * usable Pack Size/Cartons entry, so an empty group contributes 0 without a
 * blank input ever becoming NaN (or being mistaken for a real zero entry).
 * Zero cartons is a real value: Pack Size 120 + Cartons 0 = 0 bottles.
 */
const packagingBottles = (packSizeRaw?: string, cartonsRaw?: string): number | null => {
  if (packSizeRaw === undefined && cartonsRaw === undefined) return null;
  const cartons = parseInt(cartonsRaw ?? '');
  if (Number.isFinite(cartons) && cartons === 0) return 0;
  const packSize = parseInt(packSizeRaw ?? '');
  if (Number.isFinite(packSize) && packSize > 0 && Number.isFinite(cartons) && cartons >= 0) {
    return packSize * cartons;
  }
  return null;
};

/**
 * Combined production for the row: TYPE 1 + TYPE 2 + TYPE 3. An empty group
 * contributes zero; when no group has a usable entry the row has no calculated
 * total yet (null), preserving the previous blank-cell behaviour.
 */
const calcTotalBottlesInNos = (e?: QualityHourlyEntry): number | null => {
  const type1 = packagingBottles(e?.packing_size, e?.cartons);
  const type2 = packagingBottles(e?.packing_size_2, e?.cartons_2);
  const type3 = packagingBottles(e?.packing_size_3, e?.cartons_3);
  if (type1 === null && type2 === null && type3 === null) {
    if (e?.bottles_in_nos !== undefined && e?.bottles_in_nos !== '') {
      const bn = parseInt(e.bottles_in_nos, 10);
      if (Number.isFinite(bn)) return bn;
    }
    return null;
  }
  return (type1 ?? 0) + (type2 ?? 0) + (type3 ?? 0);
};

const calcBottlesInNos = (e?: QualityHourlyEntry): string => {
  const total = calcTotalBottlesInNos(e);
  return total === null ? '' : String(total);
};

/**
 * Efficiency % of an hourly row = combined actual bottles (TYPE 1 + TYPE 2 +
 * TYPE 3) ÷ that row's theoretical "As Per Speed" bottles × 100, where the theoretical
 * quantity uses the machine's own Gob count (see calculateTheoreticalBottles)
 * scaled by the row's actual period duration. Hourly rows keep duration 1
 * (unchanged result); split-affected rows use (period_end − period_start).
 */
const calcEffForEntry = (e?: QualityHourlyEntry, gobCount = 0, durationHours = 1): string => {
  if (!e?.bottle_id) return '';
  const bottlesN = calcTotalBottlesInNos(e);
  if (bottlesN === null) {
    if (e.efficiency_percentage !== undefined && e.efficiency_percentage !== '') {
      const stored = parseFloat(e.efficiency_percentage);
      if (!Number.isNaN(stored)) {
        return stored === 0 ? '0' : stored.toFixed(1);
      }
    }
    return '';
  }
  const speed = parseFloat(e.speed_per_min);
  // A combined zero (e.g. one group explicitly has zero cartons) means zero
  // actual bottles, so the row shows 0% instead of a blank cell. This also
  // gives the row a real 0 to contribute to the summary average, matching the
  // zero-carton rule used by the production reports.
  if (bottlesN === 0) return '0';
  // Actual row duration drives the expected production. A zero/invalid
  // duration or a missing speed has no meaningful expected output, so the
  // efficiency is left blank instead of dividing by zero or showing NaN.
  if (!Number.isFinite(durationHours) || durationHours <= 0) return '';
  const theoretical = calculateTheoreticalBottles(speed, gobCount, durationHours);
  if (!Number.isFinite(bottlesN) || bottlesN <= 0 || !Number.isFinite(theoretical) || theoretical <= 0) return '';
  const efficiency = (bottlesN / theoretical) * 100;
  if (!Number.isFinite(efficiency)) return '';
  if (efficiency === 0) return '0';
  // Efficiency is displayed exactly as calculated, including values above
  // 100% — actual output may exceed the rated speed. Display rounding only:
  // the final percentage is formatted to two decimal places; the underlying
  // value is unchanged (the save path converts this string back to a number,
  // so persisted data is unaffected by the extra display digit).
  return efficiency.toFixed(1);
};

const calcRowAverage = (e: QualityHourlyEntry | undefined, gobCount: number): string => {
  if (!e) return '';
  const f = parseFloat(e.weight_front);
  const r = parseFloat(e.weight_rear);
  if (gobCount === 3) {
    const m = parseFloat(e.weight_middle);
    const vals = [f, m, r].filter((v) => !isNaN(v));
    if (!vals.length) return '';
    return (vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1);
  }
  const vals = [f, r].filter((v) => !isNaN(v));
  if (!vals.length) return '';
  return (vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1);
};

/**
 * Complete report model for ONE machine of the selected production date.
 *
 * Export Excel and Print both use this builder for all four machines so every
 * machine report is produced from the same stored rows, timelines, durations,
 * shift assignments and summary rules the on-screen table uses. It changes no
 * calculation: it only evaluates the existing helpers with a machine number
 * instead of the currently selected tab. `store` carries the already-loaded
 * 24 x 4 grid for the date, so each machine reads its own production records.
 */
interface MachineReportModel {
  machineNo: number;
  gobCount: number;
  hasM: boolean;
  rows: Record<string, QualityHourlyEntry>;
  displayKeys: string[];
  timelineSlots: Record<string, LayerOutSlot>;
  durationByKey: Record<string, number>;
  shiftIdxByKey: Record<string, number>;
  productionTimeSlots: Record<string, ProductionTimeSlot>;
  dayAvgs: { front: string; middle: string; rear: string; avg: string };
  stats: {
    totalCartons: number;
    totalCartonsType2: number;
    totalCartonsType3: number;
    totalBottles: number;
    avgEff: string;
  };
}

const buildMachineReportModel = (
  machineNo: number,
  date: string,
  store: QualityHourlyStore,
  inputs: LayerOutInputStore,
  gobCount: number,
): MachineReportModel => {
  const machineKey = String(machineNo);
  const rows = store[date]?.[machineKey] ?? {};
  const { orderedKeys, slots } = buildLayerOutTimelineForDateMachine(
    date,
    machineKey,
    store,
    inputs,
  );

  // Same duration rule as the on-screen table: the row's real period when it
  // has one, otherwise the ordering-derived interval (hourly rows stay 1 hour).
  const durationByKey: Record<string, number> = {};
  for (const k of orderedKeys) {
    const slot = slots[k];
    durationByKey[k] = slot
      ? slot.durationMinutes / 60
      : durationHoursFromEntry(rows[k], getDurationHoursForKey(orderedKeys, k));
  }

  // Same shift-index rule as the on-screen table, including split rows
  // inheriting their parent hour's shift.
  const shiftIdxByKey: Record<string, number> = {};
  const hourlyShift = new Map<string, number>(
    PRODUCTION_TIMES.map((pt) => [pt.time, pt.shift_id - 1]),
  );
  for (const k of orderedKeys) {
    if (hourlyShift.has(k)) {
      shiftIdxByKey[k] = hourlyShift.get(k) ?? 0;
    } else {
      const tOwn = toTimelineMinutes(k);
      let s = 0;
      for (const pt of PRODUCTION_TIMES) {
        const tPt = toTimelineMinutes(pt.time);
        if (tPt !== null && tOwn !== null && tPt <= tOwn) s = pt.shift_id - 1;
        else break;
      }
      const stored = rows[k]?.shift_id;
      shiftIdxByKey[k] = stored ? Math.max(0, Math.min(2, stored - 1)) : s;
    }
  }

  const layerOut = layerOutValuesForDateMachine(inputs, date, machineKey);
  const productionTimeSlots = buildProductionTimeline(
    orderedKeys,
    slots,
    shiftIdxByKey,
    layerOut,
  );

  const hasM = gobCount === 3;

  // Day Avg / Summary — identical rules to the on-screen memo, per machine.
  const collect = (field: 'weight_front' | 'weight_middle' | 'weight_rear'): string => {
    const vals: number[] = [];
    for (const k of orderedKeys) {
      const v = parseFloat(rows[k]?.[field] ?? '');
      if (!isNaN(v)) vals.push(v);
    }
    return vals.length ? (vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1) : '';
  };
  const avgVals: number[] = [];
  for (const k of orderedKeys) {
    const v = parseFloat(calcRowAverage(rows[k], gobCount));
    if (!isNaN(v)) avgVals.push(v);
  }
  const dayAvgs = {
    front: collect('weight_front'),
    middle: collect('weight_middle'),
    rear: collect('weight_rear'),
    avg: avgVals.length ? (avgVals.reduce((s, v) => s + v, 0) / avgVals.length).toFixed(1) : '',
  };

  let totalCartons = 0;
  let totalCartonsType2 = 0;
  let totalCartonsType3 = 0;
  let totalBottles = 0;
  let totalActualUnits = 0;
  let totalTargetUnits = 0;
  for (const k of orderedKeys) {
    const e = rows[k];
    const ct = parseInt(e?.cartons ?? '');
    if (!isNaN(ct)) totalCartons += ct;
    const ct2 = parseInt(e?.cartons_2 ?? '');
    if (!isNaN(ct2)) totalCartonsType2 += ct2;
    const ct3 = parseInt(e?.cartons_3 ?? '');
    if (!isNaN(ct3)) totalCartonsType3 += ct3;
    const pieces = calcTotalBottlesInNos(e);
    if (pieces !== null) totalBottles += pieces;
    // Day Avg / Summary is total actual production units ÷ total As-Per-Speed
    // target units, on the same PRODUCTION TIME basis as the Machine Wise
    // Production and Efficiency report: the row's Production Timeline minutes
    // (Lehr Out adjusted), not its raw Packing/Layer-Out duration. A row
    // contributes only when both its actual count and its speed/duration-based
    // target are valid; a real zero actual still contributes 0 to the numerator.
    const durationHours = productionTimeSlots[k]?.durationMinutes
      ? productionTimeSlots[k].durationMinutes / 60
      : durationByKey[k] ?? 1;
    const speed = parseFloat(e?.speed_per_min ?? '');
    const theoretical = Number.isFinite(speed) && speed > 0 && Number.isFinite(durationHours) && durationHours > 0
      ? calculateTheoreticalBottles(speed, gobCount, durationHours)
      : 0;
    if (Number.isFinite(theoretical) && theoretical > 0 && pieces !== null && Number.isFinite(pieces)) {
      totalActualUnits += pieces;
      totalTargetUnits += theoretical;
    }
  }

  return {
    machineNo,
    gobCount,
    hasM,
    rows,
    displayKeys: orderedKeys,
    timelineSlots: slots,
    durationByKey,
    shiftIdxByKey,
    productionTimeSlots,
    dayAvgs,
    stats: {
      totalCartons,
      totalCartonsType2,
      totalCartonsType3,
      totalBottles,
      avgEff: totalTargetUnits > 0 ? ((totalActualUnits / totalTargetUnits) * 100).toFixed(1) : '—',
    },
  };
};

const hasBottleSelection = (value: unknown): boolean => {
  if (value == null) return false;
  return String(value).trim() !== '';
};

/**
 * The ONE hourly slot of this machine and day that is still current — the
 * entry the "+" / "−" buttons belong to. Empty string when no bottle has been
 * picked yet (every row is still a new-job row).
 *
 * A machine runs one job at a time and a job runs across consecutive hours, so
 * exactly one entry is current and the bottle/action area has two states:
 *
 *  - an entry with no bottle yet starts a job: it keeps the bottle dropdown so
 *    a bottle can be picked,
 *  - once a bottle is picked the entry shows the bottle as plain text and the
 *    "+" / "−" buttons instead,
 *  - "+" copies that entry into the next hour with the same Job ID, so the
 *    entry it was copied from becomes historical: plain bottle text, no
 *    dropdown, no "+", no "−",
 *  - when a later entry starts another job the earlier Job ID is closed for
 *    good, so even its newest entry loses the buttons and can no longer be
 *    extended.
 *
 * The current entry is therefore the newest entry that carries a bottle: it is
 * the newest entry of the newest job, and every older filled entry belongs to
 * a job that has already been extended or closed. It is resolved from the real
 * entries and the chronological entry time (PRODUCTION_TIMES is in
 * production-shift order, which is the chronological order of the day) and
 * never from "the last row of the grid" or from an array index, so gaps in the
 * grid cannot promote the wrong row and there can never be two "+" buttons for
 * one job. Because it is derived from the loaded/saved rows on every render,
 * the rule holds after "+", Save, refresh, date navigation and loads
 * from the backend without any extra bookkeeping.
 */
const activeJobEntryTime = (rows: Record<string, QualityHourlyEntry | undefined>): string => {
  // Chronological (production-timeline) order so split rows participate
  // without changing the result when no splits exist.
  let activeTime = '';
  for (const key of getOrderedDisplayKeys(rows)) {
    if (hasBottleSelection(rows[key]?.bottle_id)) activeTime = key;
  }
  return activeTime;
};

// ── Hourly Production bottle dropdown ───────────────────────────────────────
// Every parent bottle is its own option, and every mapped child is also its own
// independent option. Each option saves its own id as `value` and shows its own
// name as `label`. The configured parent id/name is kept on every child option
// so search still matches the parent (and so the parent link is available
// wherever the bottle's configuration needs resolving). The mapping itself is
// never altered here.
interface BottleOption {
  /** Unique option key — the option bottle's own id (parent or child). */
  key: string;
  /** Bottle id saved into the hourly row (the selected parent/child's own id). */
  value: string;
  /** Name shown in the dropdown and hourly row (the selected parent/child's own name). */
  label: string;
  /** Configured/parent bottle id, retained so a child still resolves to its parent config. */
  parentBottleId: string;
  /** Configured/parent bottle name — matched by the search filter for child options. */
  parentBottleName: string;
}

/**
 * Searchable, lightweight bottle picker for the hourly grid. It replaces the
 * native <select> so an operator can type to filter the (potentially long)
 * bottle list. Styling matches the surrounding grid: transparent until hovered,
 * the option panel overlays the table without reflowing it.
 */
const BottleSearchSelect: React.FC<{
  value: string;
  options: BottleOption[];
  disabled?: boolean;
  title?: string;
  placeholder?: string;
  onChange: (value: string) => void;
}> = ({ value, options, disabled = false, title, placeholder = '— Select bottle', onChange }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => options.find((o) => o.key === value) ?? null, [options, value]);

  // Close on outside click / Escape. Local state only — no request, no parent
  // render, so filtering stays responsive while typing.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const t = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    // Each option is one parent or child bottle: match its own name/id AND its
    // parent's name/id, so typing part of a parent surfaces the parent plus
    // every child option mapped under it.
    return options.filter((o) =>
      o.label.toLowerCase().includes(q) ||
      o.value.toLowerCase().includes(q) ||
      o.parentBottleName.toLowerCase().includes(q) ||
      o.parentBottleId.toLowerCase().includes(q)
    );
  }, [options, query]);

  return (
    <div ref={rootRef} style={{ position: 'relative', flex: 1, minWidth: 0 }}>
      <button
        type="button"
        disabled={disabled}
        title={title}
        onClick={() => { if (!disabled) setOpen((o) => !o); }}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px',
          width: '100%', minWidth: 0,
          padding: '3px 5px',
          fontSize: '12px',
          fontWeight: 400,
          color: selected ? C.textMain : '#94a3b8',
          backgroundColor: 'transparent',
          border: `1px solid ${open ? '#2563eb' : 'transparent'}`,
          borderRadius: '4px',
          cursor: disabled ? 'not-allowed' : 'pointer',
          outline: 'none',
          textAlign: 'left',
          opacity: disabled ? 0.6 : 1,
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={12} style={{ flexShrink: 0, color: '#94a3b8' }} />
      </button>
      {open && !disabled && (
        <div
          className="bottle-dropdown-panel"
          style={{
            position: 'absolute', top: '100%', left: 0, zIndex: 60, marginTop: '2px',
            width: '400px', maxWidth: '70vw',
            backgroundColor: C.white,
            border: `1px solid ${C.border}`,
            borderRadius: '6px',
            boxShadow: '0 8px 24px rgba(15, 23, 42, 0.18)',
            overflow: 'hidden',
          }}
        >
          <div style={{ padding: '6px', borderBottom: `1px solid ${C.border}` }}>
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search bottle..."
              style={{
                width: '100%', boxSizing: 'border-box',
                padding: '4px 7px', fontSize: '12px',
                color: C.textMain, backgroundColor: C.white,
                border: `1px solid ${C.border}`, borderRadius: '4px',
                outline: 'none',
              }}
            />
          </div>
          <div style={{ maxHeight: '220px', overflowY: 'auto' }}>
            {matches.length === 0 ? (
              <div style={{ padding: '10px 12px', fontSize: '12px', color: '#94a3b8' }}>No bottles found.</div>
            ) : (
              matches.map((o) => (
                <div
                  key={o.key}
                  onMouseDown={(e) => { e.preventDefault(); onChange(o.value); setOpen(false); }}
                  title={o.label || undefined}
                  style={{
                    padding: '6px 10px', fontSize: '12px', color: C.textMain, cursor: 'pointer',
                    whiteSpace: 'normal', wordBreak: 'break-word',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#eff6ff'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  <span style={{ fontWeight: 500 }}>{o.label}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
 
// Remarks field with hover tooltip and floating multiline editor
const RemarksField: React.FC<{
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  placeholder?: string;
}> = ({ value, disabled, onChange, placeholder = 'Remarks' }) => {
  const [showTooltip, setShowTooltip] = useState(false);
  const [showEditor, setShowEditor] = useState(false);
  const [editorValue, setEditorValue] = useState(value);
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null);
  const [editorPos, setEditorPos] = useState<{ x: number; y: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Last cursor position, so the tooltip can track the pointer instead of the
  // input box and sit to its LEFT.
  const mouseRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
 
  const updateTooltipPos = useCallback(() => {
    const el = tooltipRef.current;
    const { x: cursorX, y: cursorY } = mouseRef.current;
    const width = el ? el.offsetWidth : 420;
    const height = el ? el.offsetHeight : 100;
    // ≈ 2 inches to the left of the cursor.
    const GAP = 60;
    const margin = 8;

    // Prefer the left of the cursor, then clamp so the tooltip never leaves
    // the viewport.
    let left = cursorX - width - GAP;
    if (left < margin) left = margin;
    if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;

    let top = cursorY - height / 2;
    if (top < margin) top = margin;
    if (top + height > window.innerHeight - margin) top = window.innerHeight - height - margin;

    setTooltipPos({ x: left, y: top });
  }, []);
 
  const updateEditorPos = useCallback(() => {
    if (inputRef.current) {
      const rect = inputRef.current.getBoundingClientRect();
      const editorWidth = 400;
      const viewportWidth = window.innerWidth;
      let left = rect.left + 8;
      if (left + editorWidth > viewportWidth - 16) {
        left = viewportWidth - editorWidth - 16;
      }
      if (left < 8) left = 8;
      setEditorPos({ x: left, y: rect.top - 8 });
    }
  }, []);
 
  useEffect(() => {
    if (showTooltip) updateTooltipPos();
  }, [showTooltip, updateTooltipPos]);
 
  useEffect(() => {
    if (showEditor) {
      setEditorValue(value);
      updateEditorPos();
      const t = window.setTimeout(() => textareaRef.current?.focus(), 0);
      return () => window.clearTimeout(t);
    }
  }, [showEditor, value, updateEditorPos]);
 
  useEffect(() => {
    if (!showTooltip && !showEditor) return;
    const handleScroll = () => {
      if (showTooltip) updateTooltipPos();
      if (showEditor) updateEditorPos();
    };
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleScroll);
    return () => {
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleScroll);
    };
  }, [showTooltip, showEditor, updateTooltipPos, updateEditorPos]);
 
  const handleSave = () => {
    onChange(editorValue);
    setShowEditor(false);
  };
 
  const handleCancel = () => {
    setEditorValue(value);
    setShowEditor(false);
  };
 
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSave();
    } else if (e.key === 'Escape') {
      handleCancel();
    }
  };
 
  const handleBlur = (e: React.FocusEvent<HTMLTextAreaElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      handleSave();
    }
  };
 
  if (!value && !showEditor) {
    return (
      <input
        type="text"
        value=""
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        ref={inputRef}
        style={{
          width: '100%', border: '1px solid transparent', borderRadius: '4px',
          padding: '4px 6px', fontSize: '12px', color: '#475569',
          backgroundColor: 'transparent', outline: 'none',
          transition: 'border-color 0.15s, background-color 0.15s',
          cursor: disabled ? 'not-allowed' : 'text',
        }}
        onFocus={(e) => {
          if (!disabled) {
            e.currentTarget.style.borderColor = '#2563eb';
            e.currentTarget.style.backgroundColor = '#ffffff';
          }
        }}
        onBlur={(e) => {
          e.currentTarget.style.borderColor = 'transparent';
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
        onClick={(e) => { if (!disabled) { e.stopPropagation(); setShowEditor(true); } }}
      />
    );
  }
 
  return (
    <div
      style={{ position: 'relative' }}
      onMouseEnter={(e) => {
        mouseRef.current = { x: e.clientX, y: e.clientY };
        if (value) { setShowTooltip(true); updateTooltipPos(); }
      }}
      onMouseMove={(e) => {
        mouseRef.current = { x: e.clientX, y: e.clientY };
        if (value) { setShowTooltip(true); updateTooltipPos(); }
      }}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <input
        type="text"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        readOnly
        ref={inputRef}
        style={{
          width: '100%', border: '1px solid transparent', borderRadius: '4px',
          padding: '4px 6px', fontSize: '12px', color: '#475569',
          backgroundColor: 'transparent', outline: 'none',
          transition: 'border-color 0.15s, background-color 0.15s',
          cursor: disabled ? 'not-allowed' : 'text',
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}
        onFocus={(e) => {
          if (!disabled) {
            e.currentTarget.style.borderColor = '#2563eb';
            e.currentTarget.style.backgroundColor = '#ffffff';
          }
        }}
        onBlur={(e) => {
          e.currentTarget.style.borderColor = 'transparent';
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
        onClick={(e) => { if (!disabled) { e.stopPropagation(); setShowEditor(true); } }}
      />
 
{showTooltip && value && !showEditor && tooltipPos && (
        <div
          ref={tooltipRef}
          style={{
            position: 'fixed', zIndex: 9999,
            left: tooltipPos.x, top: tooltipPos.y,
            width: '520px', maxWidth: '80vw',
            maxHeight: '70vh', overflowY: 'auto',
            padding: '16px 20px',
            fontSize: '21px', lineHeight: 1.6,
            color: '#1e293b', backgroundColor: '#ffffff',
            border: '1px solid #e2e8f0', borderRadius: '10px',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.20)',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            pointerEvents: 'none',
          }}
        >
          {value}
        </div>
      )}

      {showEditor && editorPos && (
        <div
          ref={editorRef}
          style={{
            position: 'fixed', zIndex: 10000,
            left: editorPos.x, top: editorPos.y,
            transform: 'translateY(-100%)',
            width: '400px', maxWidth: '90vw',
            backgroundColor: '#ffffff',
            border: '1px solid #e2e8f0', borderRadius: '8px',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.22)',
            padding: '12px',
          }}
        >
          <textarea
            ref={textareaRef}
            value={editorValue}
            onChange={(e) => setEditorValue(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={handleBlur}
            placeholder="Enter remark..."
            style={{
              width: '100%', boxSizing: 'border-box', minHeight: '100px',
              padding: '8px 10px', fontSize: '12px', fontFamily: 'inherit',
              color: '#1e293b', backgroundColor: '#ffffff',
              border: '1px solid #e2e8f0', borderRadius: '6px',
              outline: 'none', resize: 'vertical',
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '10px' }}>
            <button
              type="button"
              onClick={handleCancel}
              style={{
                padding: '6px 14px', fontSize: '12px', fontWeight: 500,
                color: '#475569', backgroundColor: '#ffffff',
                border: '1px solid #e2e8f0', borderRadius: '6px',
                cursor: 'pointer', transition: 'background-color 0.15s',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              style={{
                padding: '6px 14px', fontSize: '12px', fontWeight: 500,
                color: '#ffffff', backgroundColor: '#2563eb',
                border: 'none', borderRadius: '6px',
                cursor: 'pointer', transition: 'background-color 0.15s',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#1d4ed8'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#2563eb'; }}
            >
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
 
// Memoized per-hourly-row <tr>. Props are referentially stable across parent
// renders (handlers are useCallback'd, availableSections/allDefectNames are
// cached), so typing in one row only re-renders that row instead of all 24.
const QualityTimeRow = React.memo<{
  time: string;
  machineNo?: number;
  /** Text shown in the Packing Timeline column (full interval, e.g. "9:00 - 10:00 AM" or "3:00 - 3:34 PM"). */
  displayTime?: string;
  /** Independent continuous Production Timeline interval for this row. */
  productionTime?: string;
  /** True for a manually inserted split row (key not in PRODUCTION_TIMES). */
  isSplitRow?: boolean;
  /** False when the row's displayed period cannot host a split point. */
  canSplit?: boolean;
  /** Dynamic shift-block height (8 + splits in the block). */
  rowSpan?: number;
  /** Actual production duration in hours (1 for hourly, fractional for splits). */
  durationHours?: number;
  /** Actual period_start label (previous displayed row's time). */
  periodStart?: string;
  /** Actual period_end label (own time). */
  periodEnd?: string;
  /** Opens the manual split-time selector for this hourly row (either timeline). */
  onSplit?: (time: string, source?: SplitTimelineSource) => void;
  /** Deletes this split row and restores the original period. */
  onDeleteSplit?: (time: string) => void;
  shiftIdx: number;
  isFirstInShift: boolean;
  entry?: QualityHourlyEntry;
  gobCount: number;
  hasM: boolean;
  /** Searchable bottle options (one per mapped child; value = that child's id). */
  bottleOptions: BottleOption[];
  allDefectNames: string[];
  defectGroups: DefectGroup[];
  loadingDefects: boolean;
  selectBottle: (time: string, bottleId: string) => void;
  patchEntry: (time: string, patch: Partial<QualityHourlyEntry>) => void;
  copyRowDown: (time: string) => void;
  removeBottle: (time: string) => void;
  canEdit: boolean;
  /** True only for the current/latest entry of the running job (controls delete/−). */
  isActiveEntry: boolean;
  /** True when the + button should be shown for this entry (next hourly slot is empty). */
  canShowPlus: boolean;
  /** Bottle name of this entry, shown as plain text once a bottle is picked. */
  bottleName: string;
  /** Row lock (Machine 1–4 tables only): when true the production fields of
   *  this hourly row are read-only. Independent for every hourly row. */
  locked: boolean;
  /** Flips this row's lock. Stable across renders so memoization still skips
   *  untouched rows; the row passes its own time + entry back. */
  toggleRowLock: (time: string, entry?: QualityHourlyEntry) => void;
  /** Column-level lock: when true this row's checkbox cannot be changed. */
  columnLocked?: boolean;
  /** True when the Production Timeline column is visible (shared by all four machine tabs). */
  showProductionTime?: boolean;
  /** True when the third Pack Type / Pack Size / Cartons group is visible. */
  showThirdPacking?: boolean;
  /** Layer Out Time (min) for this shift, shown once in the merged shift cell. */
  layerOutValue?: string;
  /** Validation message for an invalid Layer Out Time entry. */
  layerOutError?: string;
  /** Updates this shift's Layer Out Time (persists with the shift-ending row's
   *  save, whose stamped interval carries the adjusted duration). */
  onLayerOutChange?: (shiftId: number, value: string) => void;
  /** True when the shift's final hourly row's save checkbox is checked: the
   *  Lehr Out input of this shift is locked (read-only) until it is unchecked. */
  layerOutLocked?: boolean;
}>(({
  time,
  machineNo,
  displayTime,
  productionTime,
  isSplitRow = false,
  canSplit = false,
  rowSpan = 8,
  durationHours = 1,
  periodStart,
  periodEnd,
  onSplit,
  onDeleteSplit,
  shiftIdx,
  isFirstInShift,
  entry,
  gobCount,
  hasM,
  bottleOptions,
  allDefectNames,
  defectGroups,
  loadingDefects,
  selectBottle,
  patchEntry,
  copyRowDown,
  removeBottle,
  canEdit,
  isActiveEntry,
  canShowPlus,
  bottleName,
  locked,
  toggleRowLock,
  columnLocked = false,
  showProductionTime = false,
  showThirdPacking = false,
  layerOutValue,
  layerOutError,
  onLayerOutChange,
  layerOutLocked = false,
}) => {
  const layerOutDisabled = !canEdit || layerOutLocked;
  const rowBg = SHIFT_ROW_BG[shiftIdx];
  // Split-group highlight: every row carrying a split_group_id (the split
  // segment and its grouped hourly row alike) shares one subtle background. It
  // is driven by the persisted group id, so it survives save/refresh/reload
  // and disappears automatically when the split (and its group) is deleted.
  // Entry ID, Job ID, calculations, scheduling and all reports are untouched
  // by this.
  const isSplitGrouped = !!(entry?.split_group_id ?? '').trim();
  const baseBg = isSplitGrouped ? SPLIT_GROUP_BG : isSplitRow ? '#f8fbff' : rowBg;
  const rowAvg = calcRowAverage(entry, gobCount);
  // Hover states: row hover only drives the background highlight, while the
  // manual Split button is gated strictly on the Time column hover — no Split
  // button is rendered permanently and hovering other cells never shows one.
  const [hovered, setHovered] = React.useState(false);
  const [timeHovered, setTimeHovered] = React.useState(false);
  const [productionTimeHovered, setProductionTimeHovered] = React.useState(false);
  void periodStart;
  void periodEnd;

  // Bottle/action area: a row without a bottle offers the dropdown; a row with
  // a bottle shows plain text. "+" visibility depends on the next hourly slot,
  // while "−" remains available only on the current/latest entry.
  const hasBottle = hasBottleSelection(entry?.bottle_id);
  const isCurrentEntry = hasBottle && isActiveEntry;

  // Production Timeline is the Packing Timeline shifted back by the applicable
  // Lehr Out minutes, staying continuous across shifts and midnight.
  const productionTimeLabel = productionTime ?? displayTime ?? time;

  // Row lock (Machine 1–4 tables only): when the row's checkbox is checked,
  // this row is read-only. Every editable field — the bottle dropdown, the
  // production fields, the defects and the "−" / split-delete buttons — is
  // disabled; only the lock checkbox itself stays usable so the row can be
  // unlocked again, and "+" is kept because it writes the NEXT row, not this
  // one. Avg / Bottles in Pieces / Pieces EFF% are display-only values with no
  // editor, so they are inherently read-only. The backend enforces the same
  // lock independently, so a disabled field is a convenience, not the guard.
  const fieldsDisabled = !canEdit || locked;

  const td: React.CSSProperties = {
    padding: '6px 10px',
    borderBottom: `1px solid ${C.border}`,
    borderRight: `1px solid ${C.border}`,
    fontSize: '12.5px',
    color: C.textMain,
    verticalAlign: 'middle',
  };
  const tdLast: React.CSSProperties = { ...td, borderRight: 'none' };
  const tdCenter: React.CSSProperties = { ...td, textAlign: 'center' };
  // Greyed "−" of a row that carries no bottle (nothing to remove) or no edit
  // permission — same look in both cases.
  const mutedActionButton: React.CSSProperties = {
    width: '24px', height: '24px', borderRadius: '5px',
    border: '1px solid #e2e8f0', backgroundColor: '#f8fafc', color: '#cbd5e1',
    fontSize: '16px', fontWeight: 700, lineHeight: 1, cursor: 'not-allowed',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    padding: 0, flexShrink: 0,
  };
  const selectStyle: React.CSSProperties = {
    width: '100%',
    padding: '3px 4px',
    fontSize: '12px',
    fontWeight: 400,
    color: C.textMain,
    backgroundColor: 'transparent',
    border: '1px solid transparent',
    borderRadius: '4px',
    cursor: canEdit ? 'pointer' : 'not-allowed',
    outline: 'none',
    textAlign: 'center',
  };
  const selectFocus = (e: React.FocusEvent<HTMLSelectElement>) => {
    e.currentTarget.style.borderColor = '#2563eb';
  };
  const selectBlur = (e: React.FocusEvent<HTMLSelectElement>) => {
    e.currentTarget.style.borderColor = 'transparent';
  };

  return (
    <tr
      key={time}
      data-qm-row-key={machineNo !== undefined ? `${machineNo}|${time}` : undefined}
      style={{ backgroundColor: baseBg }}
      onMouseEnter={(e) => { setHovered(true); e.currentTarget.style.backgroundColor = '#ecf1ff'; }}
      onMouseLeave={(e) => { setHovered(false); e.currentTarget.style.backgroundColor = baseBg; }}
    >
      {isFirstInShift && (() => {
        const compactLayerOut = layerOutValue !== undefined && rowSpan <= 2;
        return (
        <td
          rowSpan={rowSpan}
          style={{
            position: 'relative',
            textAlign: 'center',
            verticalAlign: 'middle',
            borderRight: `1px solid ${C.border}`,
            borderBottom: `1px solid ${C.border}`,
            width: '48px',
            minWidth: '48px',
            maxWidth: '48px',
            backgroundColor: SHIFT_CELL_BG[shiftIdx],
            padding: '6px 2px',
            boxSizing: 'border-box',
          }}
        >
          <div
            style={
              compactLayerOut
                ? {
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '4px',
                  }
                : undefined
            }
          >
            <div
              style={{
                fontSize: '10px',
                fontWeight: 700,
                color: SHIFT_CELL_COLOR[shiftIdx],
                letterSpacing: '0.04em',
                textTransform: 'uppercase',
                whiteSpace: 'nowrap',
                lineHeight: 1.2,
                userSelect: 'none',
              }}
            >
              {SHIFT_LABELS[shiftIdx]}
            </div>
            {layerOutValue !== undefined && (
              <div
                style={
                  compactLayerOut
                    ? {
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: '1px',
                        padding: '0 2px',
                        boxSizing: 'border-box',
                      }
                    : {
                        position: 'absolute',
                        left: 0,
                        right: 0,
                        bottom: '4px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: '1px',
                        padding: '0 2px',
                        boxSizing: 'border-box',
                      }
                }
              >
                <label
                  htmlFor={`layer-out-${shiftIdx + 1}-${time}`}
                  style={{ fontSize: '10px', fontWeight: 700, color: SHIFT_CELL_COLOR[shiftIdx], letterSpacing: '0.02em', whiteSpace: 'nowrap', userSelect: 'none', lineHeight: 1.1 }}
                >
                  Lehr Out
                </label>
                <input
                  id={`layer-out-${shiftIdx + 1}-${time}`}
                  data-qm-layerout={machineNo !== undefined ? `${machineNo}|${shiftIdx + 1}` : undefined}
                  type="number"
                  min={LAYER_OUT_MIN_MINUTES}
                  max={LAYER_OUT_MAX_MINUTES}
                  step={1}
                  value={layerOutValue}
                  disabled={layerOutDisabled}
                  onChange={(e) => onLayerOutChange?.(shiftIdx + 1, e.target.value)}
                  placeholder="0"
                  title={layerOutError || (layerOutLocked ? 'Lehr Out is locked — uncheck the final hour row checkbox to edit it.' : "Minutes from the start of the shift's final hour to layer out (0–119). Persists with the row save: lock & check the row checkbox to keep it across refreshes.")}
                  style={{
                    width: '38px',
                    minWidth: 0,
                    maxWidth: '38px',
                    boxSizing: 'border-box',
                    padding: '2px 1px',
                    fontSize: '15px',
                    textAlign: 'center',
                    color: C.textMain,
                    backgroundColor: 'transparent',
                    border: `1px solid ${layerOutError ? '#fca5a5' : C.border}`,
                    borderRadius: '4px',
                    outline: 'none',
                    cursor: layerOutDisabled ? 'not-allowed' : 'text',
                    opacity: layerOutDisabled ? 0.6 : 1,
                  }}
                />
                {layerOutError && (
                  <span
                    title={layerOutError}
                    style={{ fontSize: '7px', lineHeight: 1.1, color: '#b91c1c', width: '100%', textAlign: 'center', wordBreak: 'break-word' }}
                  >
                    {layerOutError}
                  </span>
                )}
              </div>
            )}
          </div>
        </td>
        );
      })()}

      <td className="qm-hide-mobile" style={{ ...tdCenter, width: '34px', padding: '4px 2px', backgroundColor: columnLocked ? '#fef2f2' : undefined }}>
        <input
          type="checkbox"
          checked={locked}
          disabled={!canEdit || columnLocked}
          onChange={() => toggleRowLock(time, entry)}
          title={columnLocked ? 'Checkbox column is locked — unlock the Lock checkbox below to change this row.' : locked ? 'Unlock this row' : 'Lock this row'}
          style={{ accentColor: columnLocked ? '#dc2626' : '#2563eb', width: '14px', height: '14px', cursor: !canEdit || columnLocked ? 'not-allowed' : 'pointer', verticalAlign: 'middle' }}
        />
      </td>

      <td
        className={showProductionTime ? 'qm-hide-mobile' : 'qm-hidden-desktop qm-hide-mobile'}
        style={{ ...tdCenter, padding: '6px 2px', fontWeight: 500, fontSize: '12px', color: C.textMuted, whiteSpace: 'nowrap' }}
        onMouseEnter={() => setProductionTimeHovered(true)}
        onMouseLeave={() => setProductionTimeHovered(false)}
      >
        <span>{productionTimeLabel}</span>
        {/* Production Timeline split control: the exact same split operation as the
            Packing Timeline column. The resulting row is shared by both
            timelines, so splitting here also splits Packing Timeline (and vice
            versa) at the corresponding boundary. */}
        {canSplit && canEdit && productionTimeHovered && onSplit && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onSplit(time, 'production'); }}
            title={`Split ${productionTimeLabel}`}
            style={{
              marginLeft: '6px',
              padding: '1px 7px',
              fontSize: '10.5px',
              fontWeight: 600,
              color: '#2563eb',
              backgroundColor: '#eff6ff',
              border: '1px solid #bfdbfe',
              borderRadius: '4px',
              cursor: 'pointer',
              verticalAlign: 'middle',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#dbeafe'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#eff6ff'; }}
          >
            Split
          </button>
        )}
        {isSplitRow && canEdit && !locked && productionTimeHovered && onDeleteSplit && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onDeleteSplit(time); }}
            title={`Delete split ${productionTimeLabel} and restore the original period`}
            style={{
              marginLeft: '6px',
              padding: '0px 6px',
              fontSize: '11px',
              fontWeight: 700,
              color: '#be123c',
              backgroundColor: '#fff1f2',
              border: '1px solid #fecdd3',
              borderRadius: '4px',
              cursor: 'pointer',
              verticalAlign: 'middle',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#ffe4e6'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#fff1f2'; }}
          >
            ×
          </button>
        )}
      </td>

      <td
        style={{ ...tdCenter, padding: '6px 2px', fontWeight: 500, fontSize: '12px', color: C.textMuted, whiteSpace: 'nowrap' }}
        onMouseEnter={() => setTimeHovered(true)}
        onMouseLeave={() => setTimeHovered(false)}
      >
        {entry?.entry_id && (
          <span style={{ color: '#2563eb', fontWeight: 600, marginRight: '6px', fontSize: '11px' }}>
            {/* E{String(entry.entry_id).padStart(3, '0')} */}
          </span>
        )}
        <span>{displayTime ?? time}</span>
        {entry?.split_group_id && (
          <span
            title={`Split group ${entry.split_group_id} — time segments created from the same split (each keeps its own entry)`}
            style={{ color: '#8a6d1b', fontWeight: 600, marginLeft: '6px', fontSize: '10.5px' }}
          >
            {/* · {entry.split_group_id} */}
          </span>
        )}
        {/* Manual Split: shown ONLY while the cursor is on this Time column —
            never permanently on every row and never when hovering other cells.
            Split rows show a delete control instead so the original period can
            be restored. */}
        {canSplit && canEdit && timeHovered && onSplit && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onSplit(time, 'packing'); }}
            title={`Split ${displayTime ?? time}`}
            style={{
              marginLeft: '6px',
              padding: '1px 7px',
              fontSize: '10.5px',
              fontWeight: 600,
              color: '#2563eb',
              backgroundColor: '#eff6ff',
              border: '1px solid #bfdbfe',
              borderRadius: '4px',
              cursor: 'pointer',
              verticalAlign: 'middle',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#dbeafe'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#eff6ff'; }}
          >
            Split
          </button>
        )}
        {isSplitRow && canEdit && !locked && timeHovered && onDeleteSplit && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onDeleteSplit(time); }}
            title={`Delete split ${displayTime ?? time} and restore the original period`}
            style={{
              marginLeft: '6px',
              padding: '0px 6px',
              fontSize: '11px',
              fontWeight: 700,
              color: '#be123c',
              backgroundColor: '#fff1f2',
              border: '1px solid #fecdd3',
              borderRadius: '4px',
              cursor: 'pointer',
              verticalAlign: 'middle',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#ffe4e6'; }}
            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#fff1f2'; }}
          >
            ×
          </button>
        )}
      </td>

      <td style={{ ...td, padding: '4px 6px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            {hasBottle ? (
              // Bottle already picked: plain text, never a dropdown. Its Job ID
              // is fixed, so this row is only extended with "+" (same Job ID) or
              // removed with "−" on the current entry.
              <span
                title={bottleName}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: '3px 5px',
                  fontSize: '12px',
                  fontWeight: 500,
                  color: C.textMain,
                  textAlign: 'left',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  opacity: canEdit ? 1 : 0.6,
                }}
              >
                {bottleName}
              </span>
            ) : (
              // New-job row: the dropdown is how the job's bottle is picked.
              // The pick is confirmed first, so the previous bottle stays
              // displayed until the user clicks Yes. Each mapped child is its
              // own option: `value` is that child's bottle id (saved as-is) and
              // `label` is that child's name (shown in this row).
              <BottleSearchSelect
                value={entry?.bottle_id ?? ''}
                options={bottleOptions}
                disabled={!canEdit || locked}
                title={!canEdit ? undefined : locked ? 'This row is locked and cannot be edited.' : undefined}
                onChange={(next) => selectBottle(time, next)}
              />
            )}

            {entry?.job_id && (
              <span
                style={{
                  fontSize: '9px',
                  color: '#64748b',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                }}
              >
                ({entry.job_id})
              </span>
            )}
          </div>
          {/* "+" extends the job into the upcoming hourly slot when that next hourly
              slot has no entry. "−" is shown alongside "+" so the entry can be deleted. */}
          {hasBottle && canShowPlus && canEdit && (
            <>
              <button
                onClick={() => copyRowDown(time)}
                title="Copy this row to the next empty slot"
                style={{
                  width: '24px', height: '24px', borderRadius: '5px',
                  border: '1px solid #bfdbfe', backgroundColor: '#eff6ff', color: '#2563eb',
                  fontSize: '16px', fontWeight: 700, lineHeight: 1, cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  padding: 0, flexShrink: 0, transition: 'background-color 0.15s',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#dbeafe'; }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#eff6ff'; }}
              >
                +
              </button>
              {!locked ? (
                <button
                  onClick={() => removeBottle(time)}
                  title="Permanently delete this row"
                  style={{
                    width: '24px', height: '24px', borderRadius: '5px',
                    border: '1px solid #fecdd3', backgroundColor: '#fff1f2', color: '#be123c',
                    fontSize: '16px', fontWeight: 700, lineHeight: 1, cursor: 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    padding: 0, flexShrink: 0, transition: 'background-color 0.15s',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#ffe4e6'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#fff1f2'; }}
                >
                  −
                </button>
              ) : (
                <button
                  disabled
                  title="This row is locked and cannot be edited."
                  style={mutedActionButton}
                >
                  −
                </button>
              )}
            </>
          )}
          {!hasBottle && (
            <button
              disabled
              title="No bottle to remove"
              style={mutedActionButton}
            >
              −
            </button>
          )}
        </div>
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, width: '48px', padding: '4px 2px' }}>
        <input
          type="checkbox"
          checked={!!(entry?.without_name ?? entry?.no_name_export)}
          disabled={fieldsDisabled}
          onChange={(e) => patchEntry(time, { without_name: e.target.checked, no_name_export: e.target.checked })}
          title={fieldsDisabled ? (locked ? 'This row is locked and cannot be edited.' : undefined) : 'Mark as without name'}
          style={{ accentColor: '#2563eb', width: '14px', height: '14px', cursor: fieldsDisabled ? 'not-allowed' : 'pointer', verticalAlign: 'middle' }}
        />
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px', width: '50px' }}>
        <NumInput value={entry?.weight_front ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { weight_front: v })} />
      </td>
      {hasM && (
        <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px', width: '50px' }}>
          <NumInput value={entry?.weight_middle ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { weight_middle: v })} />
        </td>
      )}
      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px', width: '50px' }}>
        <NumInput value={entry?.weight_rear ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { weight_rear: v })} />
      </td>

      <td style={{ ...tdCenter, fontSize: '12px', fontWeight: rowAvg ? 600 : 400, color: rowAvg ? '#1e293b' : '#94a3b8' }}>
        {rowAvg || ''}
      </td>

      <td style={{ ...tdCenter, padding: '4px 4px' }}>
        <NumInput value={entry?.speed_per_min ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { speed_per_min: v })} />
      </td>

      {/* TYPE 1 packaging entry (existing packing_category / packing_size / cartons). */}
      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px' }}>
        <PackingMultiSelect
          selected={entry?.packing_category ?? []}
          disabled={fieldsDisabled}
          onChange={(v) => patchEntry(time, { packing_category: v })}
        />
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
        <NumInput value={entry?.packing_size ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { packing_size: v })} />
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
        <NumInput value={entry?.cartons ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { cartons: v })} />
      </td>

      {/* TYPE 2 packaging entry — independent fields, never shared with TYPE 1. */}
      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px' }}>
        <PackingMultiSelect
          selected={entry?.packing_category_2 ?? []}
          disabled={fieldsDisabled}
          onChange={(v) => patchEntry(time, { packing_category_2: v })}
        />
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
        <NumInput value={entry?.packing_size_2 ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { packing_size_2: v })} />
      </td>

      <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
        <NumInput value={entry?.cartons_2 ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { cartons_2: v })} />
      </td>

      {/* TYPE 3 packaging entry — independent fields, shown on demand. */}
      {showThirdPacking && (
        <>
          <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 2px' }}>
            <PackingMultiSelect
              selected={entry?.packing_category_3 ?? []}
              disabled={fieldsDisabled}
              onChange={(v) => patchEntry(time, { packing_category_3: v })}
            />
          </td>

          <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
            <NumInput value={entry?.packing_size_3 ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { packing_size_3: v })} />
          </td>

          <td className="qm-hide-mobile" style={{ ...tdCenter, padding: '4px 4px' }}>
            <NumInput value={entry?.cartons_3 ?? ''} disabled={fieldsDisabled} onChange={(v) => patchEntry(time, { cartons_3: v })} />
          </td>

          <td className="qm-hide-mobile" style={{ ...tdCenter, width: '44px', padding: '4px 2px' }}>
            <input
              type="checkbox"
              checked={!!entry?.sample}
              disabled={fieldsDisabled}
              onChange={(e) => patchEntry(time, { sample: e.target.checked })}
              title={fieldsDisabled ? (locked ? 'This row is locked and cannot be edited.' : undefined) : 'Mark Type 3 as sample'}
              style={{ accentColor: '#2563eb', width: '14px', height: '14px', cursor: fieldsDisabled ? 'not-allowed' : 'pointer', verticalAlign: 'middle' }}
            />
          </td>
        </>
      )}

      <td style={{ ...tdCenter, fontWeight: 500 }}>
        {calcBottlesInNos(entry)}
      </td>

      <td style={tdCenter}>
        <EffBadge val={calcEffForEntry(entry, gobCount, durationHours)} />
      </td>

      <td className="qm-col-remarks" style={{ ...tdLast, padding: '4px 8px', minWidth: '120px', width: '120px' }}>
        <RemarksField
          value={entry?.remarks ?? ''}
          disabled={fieldsDisabled}
          onChange={(v) => patchEntry(time, { remarks: v })}
          placeholder={fieldsDisabled ? '' : 'Remarks'}
        />
      </td>
    </tr>
  );
});

// ─── Module ────────────────────────────────────────────────────────────────
export const QualityControlModule: React.FC = () => {
  const { machines, bottles, getBottlesForMachine, bottleMasterRecords } = useERP();
  const { hasPermission } = useAuth();
  const canEdit = hasPermission(MODULES.QUALITY_CONTROL, 'edit');

  const [activeMachine, setActiveMachine] = useState(1);
  // Production Timeline column visibility — UI-only, shared by all four
  // machine tabs for the whole session (default hidden). No data is changed.
  const [showProductionTimeline, setShowProductionTimeline] = useState(false);
  // Third packaging group visibility — UI-only, toggled from the Remarks header
  // and shared by all four machine tabs (default hidden).
  const [showThirdPacking, setShowThirdPacking] = useState(false);
  // Floating label for the Remarks-header eye button, shown only while the
  // cursor is directly over that button.
  const [thirdPackingToggleHovered, setThirdPackingToggleHovered] = useState(false);
  // Re-Packing Report layout (SQC/QC HOLD ↔ NUMBERING). Shared by the top-right
  // report selector and the navigation-bar report tabs so both views stay in
  // sync — purely UI navigation state, no data logic affected.
  const [selectedReportType, setSelectedReportType] = useState<'sqc' | 'numbering'>('sqc');
  const [navDate, setNavDate] = useState<Date>(() => new Date());
  // The navigation bar is always visible; only the print flow changes what is
  // rendered on paper. The scope tells @media print which single view to show:
  // the selected report, or the Speed & Weight / Monthly Draw view.
  const [printScope, setPrintScope] = useState<'report' | 'other' | null>(null);

  // Monthly Draw month selector (kept separate so it doesn't affect day-based tabs).
  const [monthlyDrawMonth, setMonthlyDrawMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const monthlyDrawLabel = (() => {
    const [y, m] = monthlyDrawMonth.split('-').map(Number);
    const names = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    return (y && m) ? `${names[m - 1]} ${y}` : monthlyDrawMonth;
  })();
  const dswrExportRef = useRef<{ exportCsv: () => void } | null>(null);
  const amrExportRef = useRef<{ exportCsv: () => void } | null>(null);
  const qualityReportRef = useRef<QualityReportHandle | null>(null);
  // Latest UI-only snapshot of the report rows, supplied by RePackingReport.
  // Kept in a ref so handing it over never triggers a re-render.
  const reportDataRef = useRef<RePackingExportData | null>(null);
  const handleReportDataReady = useCallback((data: RePackingExportData) => {
    reportDataRef.current = data;
  }, []);

  const isToday = toIso(navDate) === toIso(new Date());
  const dateKey = toIso(navDate);
  const dateLabel = toDisplay(navDate);
  const qualityClientId = useMemo(() => getQualityClientId(), []);
  const activeDateRef = useRef(dateKey);
  activeDateRef.current = dateKey;
  const syncTokenRef = useRef(0);
  const lastRemoteSeqByDateRef = useRef<Record<string, number>>({});
  const syncDebounceTimerRef = useRef<number | null>(null);

  // Two-line report header (company + report title) shown on every printed and
  // exported report. The month/year follows the reporting date in view.
  const reportHeader = useMemo(() => getReportHeaderLines(dateKey), [dateKey]);

  // Gob type drives the Weight F/M/R columns (3-gob ⇒ middle column).
  const gobCount =
    machines.find((m) => m.code === `MAC-${String(activeMachine).padStart(2, '0')}`)?.gobCount ??
    (DB_MACHINE_MASTER.find((m) => m.machine_no === activeMachine)?.gob_type === '3-gob' ? 3 : 2);
  const hasM = gobCount === 3;

  // ── Store: unsaved edits are kept per date + machine in memory ───────────
  const [productionStore, setProductionStore] = useState<Record<string, Record<string, Record<string, QualityHourlyEntry>>>>({});
  // Layer Out Time inputs, keyed by date -> machine -> shift. Kept across
  // date navigation so a third-shift entry can carry into the following day's
  // first row. The values themselves are not stored in the database: after a
  // save they are rebuilt from the persisted row periods
  // (layerOutInputsFromSavedPeriods) whenever a date reloads.
  const [layerOutInputs, setLayerOutInputs] = useState<LayerOutInputStore>({});
  // Shift inputs edited during THIS session ("dateKey|machine|shift"). Rebuilds
  // after a load must never overwrite a value the operator just typed but has
  // not re-saved through a row lock yet — the stored periods still hold the
  // previous save's state.
  const layerOutTouchedRef = useRef<Set<string>>(new Set());
  const [shiftStore, setShiftStore] = useState<Record<string, QualityShiftMap>>({});
  const [savedFlags, setSavedFlags] = useState<Record<string, boolean>>({});
  const [loadedDates, setLoadedDates] = useState<Record<string, boolean>>({});
  const [loadErrors, setLoadErrors] = useState<Record<string, boolean>>({});
  // Exact reason a date failed to load (expired session, permission, server
  // error, ...). Shown in the existing error banner so a failed refresh is
  // never mistaken for "the database is empty".
  const [loadErrorDetails, setLoadErrorDetails] = useState<Record<string, string>>({});
  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);
  const [loadingDefects, setLoadingDefects] = useState<boolean>(true);

  // Parent → child bottle map, read from the existing parent/child mapping API
  // (production.bottle_master.group_id). It supplies one dropdown option per
  // mapped child (id saved, name shown) and keeps each option's parent id/name
  // for search. The mapping/group_id data itself is never written here; the
  // parent bottles still come from the machine's existing configuration.
  // Fetched once per module mount; on failure the dropdown simply offers the
  // parent's own name as before.
  const [childrenByParent, setChildrenByParent] = useState<Map<string, { id: string; name: string }[]>>(
    () => new Map()
  );
  useEffect(() => {
    let cancelled = false;
    planningRepository
      .fetchParentChildMappings()
      .then((res) => {
        if (cancelled || !res.ok) return;
        const next = new Map<string, { id: string; name: string }[]>();
        for (const m of res.mappings) {
          const list = next.get(m.parentBottleId);
          if (list) list.push({ id: m.childBottleId, name: m.childBottleName });
          else next.set(m.parentBottleId, [{ id: m.childBottleId, name: m.childBottleName }]);
        }
        setChildrenByParent(next);
      })
      .catch(() => { /* keep parent names as a safe fallback */ });
    return () => { cancelled = true; };
  }, []);

  // Dates that received a cross-midnight continuation row via "+". The row
  // lives under its OWN date key, so these dates are persisted together with
  // the current date's save (otherwise the continuation never reaches storage).
  const continuationDates = useRef<Record<string, boolean>>({});

  // Rows edited (or created) in this session, per date + machine + time. Only
  // these rows — plus rows that carry meaningful data — are sent on Save, so a
  // save never sends the whole pre-loaded 96-slot grid and never drops a row.
  // Each mark is stamped with a monotonically increasing sequence number: a
  // save can then clear exactly the marks it persisted and leave marks that
  // were written again while the request was in flight, so an edit made
  // mid-request can never be dropped from the next manual save.
  const touchedTimes = useRef<Record<string, Record<string, Record<string, number>>>>({});
  const touchSeq = useRef(0);
  // Saved split rows the operator deleted locally (date -> machine -> times).
  // Sent explicitly on the next Save so the backend drops those DB rows and the
  // delete persists after Save/Refresh/reload. Unsaved splits need no entry.
  const deletedSplitsRef = useRef<Record<string, Record<string, Set<string>>>>({});

  const productionStoreRef = useRef(productionStore);
  useEffect(() => {
    productionStoreRef.current = productionStore;
  }, [productionStore]);

  const layerOutInputsRef = useRef(layerOutInputs);
  useEffect(() => {
    layerOutInputsRef.current = layerOutInputs;
  }, [layerOutInputs]);

  const shiftStoreRef = useRef(shiftStore);
  useEffect(() => {
    shiftStoreRef.current = shiftStore;
  }, [shiftStore]);

  // ── Checkbox-save status ───────────────────────────────────────────────
  // No auto-save: edits only mark rows touched in memory. The database is
  // written exclusively by checking a row's checkbox (single-row save + lock).
  const [saveStatus, setSaveStatus] = useState<ManualSaveStatus>('idle');
  const [saveError, setSaveError] = useState('');

  // ── Column-level Lock (checkbox column guard, Machine 1–4 tables only) ──
  // This is a UI-only guard over the row-checkbox column: when checked, row
  // checkboxes cannot be changed; when unchecked, the existing save behavior
  // applies. It is deliberately DISTINCT from hpr.hourly_production.is_locked
  // (row-level, backend-enforced, unchanged below): it never writes row data,
  // never overwrites or deletes saved rows, and never bypasses backend
  // validation. Persisted in localStorage per date + machine so it survives a
  // page refresh on this browser without any database schema change.
  const columnLockKey = `qm-column-lock:${dateKey}:M${activeMachine}`;
  const [columnLocked, setColumnLocked] = useState<boolean>(false);
  useEffect(() => {
    try {
      setColumnLocked(localStorage.getItem(columnLockKey) === '1');
    } catch {
      setColumnLocked(false);
    }
  }, [columnLockKey]);
  useEffect(() => {
    try {
      localStorage.setItem(columnLockKey, columnLocked ? '1' : '0');
    } catch {
      /* storage unavailable — lock still works for this session */
    }
  }, [columnLockKey, columnLocked]);
  const toggleColumnLock = useCallback(() => {
    if (!canEdit) return;
    setColumnLocked((prev) => {
      const next = !prev;
      toast.success(next ? 'Checkbox column locked — row checkboxes cannot be changed.' : 'Checkbox column unlocked.');
      return next;
    });
  }, [canEdit]);

  // ── Bottle/job-change confirmation ─────────────────────────────────────
  // A bottle pick (or bottle removal) starts/clears a JOB, so it is staged
  // here and applied only after the user clicks Yes. Until then the store —
  // the source of truth — is untouched, so No keeps the previous bottle/JOB.
  type PendingJobChange =
    | { kind: 'select'; time: string; bottleId: string }
    | { kind: 'remove'; time: string };
  const [pendingJobChange, setPendingJobChange] = useState<PendingJobChange | null>(null);

  // Guards Save against concurrent/duplicate submissions.
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);

  // Manual navbar Refresh state (re-fetches monitor + child reports together).
  const refreshingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);

  // In-flight promises used to deduplicate concurrent loads for the same date
  // (StrictMode double-effects, rapid date navigation share one request).
  const inFlightRef = useRef<Record<string, Promise<QualityDayLoad> | undefined>>({});

  useEffect(() => {
    let active = true;
    qualityRepository.getDefects(true).then((defects) => {
      if (!active) return;
      // Group whatever active categories the master table returned — `Other`
      // and any future category need no code change here.
      setDefectGroups(groupDefectsByType(defects));
      setLoadingDefects(false);
    }).catch((err) => {
      if (active) {
        setLoadingDefects(false);
        // Never swallow it: without the defect list the dropdown is empty and
        // defect selection silently stops working, so say exactly why.
        toast.error(
          err instanceof Error && err.message
            ? `Could not load the defect list — ${err.message}`
            : 'Could not load the defect list. Defects cannot be selected right now.'
        );
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const applyLoadedDay = useCallback(
    (
      targetDate: string,
      hourly: QualityDayHourly | undefined,
      shifts: QualityShiftMap | undefined,
      options: { dropDeletedPersisted?: boolean } = {},
    ) => {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const focusedLayerOutKey =
        activeEl instanceof HTMLElement ? activeEl.getAttribute('data-qm-layerout') : null;
      const focusedRowKey =
        !focusedLayerOutKey && activeEl instanceof HTMLElement
          ? activeEl.closest('tr[data-qm-row-key]')?.getAttribute('data-qm-row-key') ?? null
          : null;

      setShiftStore((prev) => ({
        ...prev,
        [targetDate]: shifts ?? {},
      }));
      setProductionStore((prev) => {
        const prevDate = prev[targetDate] ?? {};
        const touched = touchedTimes.current[targetDate];
        const serverDate = hourly ?? {};
        const mergedDate: Record<string, Record<string, QualityHourlyEntry>> = {};
        const machineKeys = new Set<string>([
          ...Object.keys(serverDate),
          ...Object.keys(prevDate),
        ]);
        for (const mKey of machineKeys) {
          const serverMachine = serverDate[mKey] ?? {};
          const localMachine = prevDate[mKey] ?? {};
          const byTime: Record<string, QualityHourlyEntry> = {};
          for (const tKey of new Set<string>([
            ...Object.keys(serverMachine),
            ...Object.keys(localMachine),
          ])) {
            const serverEntry = serverMachine[tKey];
            const localEntry = localMachine[tKey];
            const rowIdentity = `${mKey}|${tKey}`;
            const isTouched = !!touched?.[mKey]?.[tKey];
            const isFocused = focusedRowKey === rowIdentity;
            if (localEntry && (isTouched || isFocused)) {
              // Preserve local unsaved edits and any row currently being edited/focused,
              // while backfilling server-assigned ids if missing.
              byTime[tKey] = {
                ...localEntry,
                entry_id: localEntry.entry_id || serverEntry?.entry_id || '',
                report_id: localEntry.report_id || serverEntry?.report_id || '',
                job_id: localEntry.job_id || serverEntry?.job_id || '',
              };
            } else if (serverEntry) {
              byTime[tKey] = serverEntry;
            } else if (
              localEntry &&
              hasMonitorData(localEntry) &&
              !(options.dropDeletedPersisted && localEntry.entry_id)
            ) {
              byTime[tKey] = localEntry;
            }
          }
          // Every row carries its explicit period (previous displayed time →
          // own time), so duration never comes from the displayed label alone
          // and survives Save → Refresh → Reload via the persisted time keys.
          mergedDate[mKey] = stampSplitPeriods(byTime);
        }
        return { ...prev, [targetDate]: mergedDate };
      });
      // Rebuild persisted Layer Out state for shifts not touched or focused locally.
      setLayerOutInputs((prev) => {
        let next = prev;
        const write = (forDate: string, machineKey: string, shiftKey: string, value: string) => {
          const byDate = { ...(next[forDate] ?? {}) };
          byDate[machineKey] = { ...(byDate[machineKey] ?? {}), [shiftKey]: value };
          next = { ...next, [forDate]: byDate };
        };
        const serverDate = hourly ?? {};
        const previousDate = addDaysIso(targetDate, -1);
        for (const [mKey, machineRows] of Object.entries(serverDate)) {
          if (!machineRows || typeof machineRows !== 'object') continue;
          const { perShift, carryMinutes } = layerOutInputsFromSavedPeriods(machineRows);
          const machineKey = String(mKey);
          for (const shiftId of [1, 2, 3]) {
            const shiftKey = String(shiftId);
            if (
              layerOutTouchedRef.current.has(`${targetDate}|${machineKey}|${shiftKey}`) ||
              focusedLayerOutKey === `${machineKey}|${shiftKey}`
            ) {
              continue;
            }
            const minutes = perShift[shiftId];
            if (minutes !== undefined) {
              const strValue = String(minutes);
              if ((next[targetDate]?.[machineKey]?.[shiftKey] ?? '') !== strValue) {
                write(targetDate, machineKey, shiftKey, strValue);
              }
            } else if (
              options.dropDeletedPersisted &&
              (next[targetDate]?.[machineKey]?.[shiftKey] ?? '') !== ''
            ) {
              write(targetDate, machineKey, shiftKey, '');
            }
          }
          if (
            carryMinutes !== null &&
            !layerOutTouchedRef.current.has(`${previousDate}|${machineKey}|3`)
          ) {
            const strCarry = String(carryMinutes);
            if ((next[previousDate]?.[machineKey]?.['3'] ?? '') !== strCarry) {
              write(previousDate, machineKey, '3', strCarry);
            }
          }
        }
        return next === prev ? prev : next;
      });
    },
    [],
  );

  // Load the latest database state whenever the selected date changes (and on
  // mount). Every date change issues a fresh fetch — never reuse previously
  // loaded rows for a date, since records may have changed or been deleted in
  // the database.
  useEffect(() => {
    let cancelled = false;
    syncTokenRef.current += 1;
    const existing = inFlightRef.current[dateKey];
    const pending = existing ?? qualityRepository.load(dateKey);
    inFlightRef.current[dateKey] = pending;
    pending.then(({ hourly, shifts, ok, error }) => {
      inFlightRef.current[dateKey] = undefined;
      if (cancelled) return;
      setLoadedDates((prev) => ({ ...prev, [dateKey]: true }));
      setLoadErrors((prev) => ({ ...prev, [dateKey]: ok === false }));
      setLoadErrorDetails((prev) => ({ ...prev, [dateKey]: ok === false ? (error ?? '') : '' }));
      if (ok === false) {
        return;
      }
      applyLoadedDay(dateKey, hourly, shifts, { dropDeletedPersisted: false });
    }).catch((err) => {
      inFlightRef.current[dateKey] = undefined;
      if (!cancelled) {
        setLoadedDates((prev) => ({ ...prev, [dateKey]: true }));
        setLoadErrors((prev) => ({ ...prev, [dateKey]: true }));
        setLoadErrorDetails((prev) => ({
          ...prev,
          [dateKey]: err instanceof Error && err.message ? err.message : '',
        }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [dateKey, applyLoadedDay]);

  const refreshActiveDateFromServer = useCallback(
    async (targetDate: string) => {
      const token = (syncTokenRef.current += 1);
      try {
        const { hourly, shifts, ok } = await qualityRepository.load(targetDate, { force: true });
        if (token !== syncTokenRef.current || targetDate !== activeDateRef.current || ok === false) {
          return;
        }
        setLoadedDates((prev) => ({ ...prev, [targetDate]: true }));
        setLoadErrors((prev) => ({ ...prev, [targetDate]: false }));
        setLoadErrorDetails((prev) => ({ ...prev, [targetDate]: '' }));
        applyLoadedDay(targetDate, hourly, shifts, { dropDeletedPersisted: true });
      } catch {
        // Leave existing UI state untouched on transient background sync failure
      }
    },
    [applyLoadedDay],
  );

  const handleManualRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    const targetDate = activeDateRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    inFlightRef.current[targetDate] = undefined;
    const token = (syncTokenRef.current += 1);
    const displayTarget = targetDate.split('-').reverse().join('-');
    try {
      const reportPromise = qualityReportRef.current
        ? qualityReportRef.current.refresh(targetDate)
        : Promise.resolve(true);
      const [{ hourly, shifts, ok, error }, reportOk] = await Promise.all([
        qualityRepository.load(targetDate, { force: true }),
        reportPromise,
      ]);
      if (token !== syncTokenRef.current || targetDate !== activeDateRef.current) {
        return;
      }
      setLoadedDates((prev) => ({ ...prev, [targetDate]: true }));
      if (ok === false) {
        const message = error || 'Could not refresh quality data.';
        setLoadErrors((prev) => ({ ...prev, [targetDate]: true }));
        setLoadErrorDetails((prev) => ({ ...prev, [targetDate]: message }));
        toast.error(message);
        return;
      }
      setLoadErrors((prev) => ({ ...prev, [targetDate]: false }));
      setLoadErrorDetails((prev) => ({ ...prev, [targetDate]: '' }));
      applyLoadedDay(targetDate, hourly, shifts, { dropDeletedPersisted: true });
      if (!reportOk) {
        toast.error(`Monitor refreshed for ${displayTarget}, but report refresh failed.`);
      } else {
        toast.success(`Refreshed quality data for ${displayTarget}`);
      }
    } catch (err) {
      if (token === syncTokenRef.current && targetDate === activeDateRef.current) {
        const message = err instanceof Error && err.message ? err.message : 'Could not refresh quality data.';
        setLoadedDates((prev) => ({ ...prev, [targetDate]: true }));
        setLoadErrors((prev) => ({ ...prev, [targetDate]: true }));
        setLoadErrorDetails((prev) => ({ ...prev, [targetDate]: message }));
        toast.error(message);
      }
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [applyLoadedDay]);

  // Realtime SSE subscription for active dateKey: auto-refreshes when other
  // logged-in devices save, lock/unlock, split, or delete rows, and performs
  // one catch-up reload on SSE reconnect after a drop.
  useEffect(() => {
    const scheduleSync = (targetDate: string, delayMs: number) => {
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
      if (delayMs <= 0) {
        void refreshActiveDateFromServer(targetDate);
        return;
      }
      syncDebounceTimerRef.current = window.setTimeout(() => {
        syncDebounceTimerRef.current = null;
        if (activeDateRef.current === targetDate) {
          void refreshActiveDateFromServer(targetDate);
        }
      }, delayMs);
    };

    const unsubscribe = qualityRepository.subscribeQualityDaily(
      [dateKey],
      (evt: QualityDailyRealtimeEvent) => {
        if (evt.date !== dateKey) return;
        if (evt.clientId && evt.clientId === qualityClientId) return;
        const prevSeq = lastRemoteSeqByDateRef.current[dateKey] ?? 0;
        if (evt.seq > 0 && evt.seq <= prevSeq) return;
        if (evt.seq > 0) lastRemoteSeqByDateRef.current[dateKey] = evt.seq;
        scheduleSync(dateKey, 150);
      },
      {
        onReconnect: () => {
          lastRemoteSeqByDateRef.current[dateKey] = 0;
          scheduleSync(dateKey, 0);
        },
      },
    );

    return () => {
      unsubscribe();
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
    };
  }, [dateKey, qualityClientId, refreshActiveDateFromServer]);

  const blankEntry = (time: string, shiftId: number): QualityHourlyEntry => ({
    entry_id: '',
    report_id: dateKey,
    machine_no: activeMachine,
    shift_id: shiftId,
    production_time: time,
    bottle_id: '',
    weight_front: '',
    weight_middle: '',
    weight_rear: '',
    weight_avg: '',
    speed_per_min: '',
    packing_category: [],
    packing_size: '',
    cartons: '',
    packing_category_2: [],
    packing_size_2: '',
    cartons_2: '',
    packing_category_3: [],
    packing_size_3: '',
    cartons_3: '',
    sample: false,
    without_name: false,
    no_name_export: false,
    bottles_in_nos: '',
    efficiency_percentage: '',
    weight_efficiency: '',
    sqc: '',
    qc_hold: 0,
    num: '',
    remarks: '',
    defect_ids: [],
    job_id: '',
    split_group_id: '',
  });

  // ── Checkbox-save plumbing ───────────────────────────────────────────────
  // Edits only touch in-memory state. Nothing here writes to the backend.

  /**
   * Marks one cell dirty and stamps it with a fresh sequence number. Only
   * ref mutation happens here, so it is safe to call from inside a
   * setProductionStore updater (React may run updaters more than once).
   */
  const markTouched = useCallback((date: string, machineKey: string, time: string) => {
    const byDate = touchedTimes.current[date] ?? (touchedTimes.current[date] = {});
    const byMachine = byDate[machineKey] ?? (byDate[machineKey] = {});
    byMachine[time] = ++touchSeq.current;
  }, []);

  // Memoized view of the active machine's hourly rows for the selected date.
  // The table body and summary read from this stable map, so editing one row
  // changes only that row's entry reference and the memoized summaries below.
  const activeRows = useMemo(
    () => productionStore[dateKey]?.[String(activeMachine)] ?? {},
    [productionStore, dateKey, activeMachine]
  );

  const reportId = useMemo(() => {
    for (const pt of PRODUCTION_TIMES) {
      const rid = activeRows[pt.time]?.report_id;
      if (rid) return rid;
    }
    return '';
  }, [activeRows]);

  const patchEntry = useCallback((time: string, patch: Partial<QualityHourlyEntry>) => {
    if (!canEdit) return;
    const mStr = String(activeMachine);
    // A locked row is read-only. The inputs of a locked row are disabled
    // already; this second check stops any other path (a keyboard shortcut, a
    // stray handler) from staging an edit the backend would reject on save
    // with "This row is locked and cannot be edited."
    if (productionStoreRef.current?.[dateKey]?.[mStr]?.[time]?.is_locked) return;
    const slot = PRODUCTION_TIMES.find((pt) => pt.time === time);
    markTouched(dateKey, mStr, time);
    // Checkbox save only: no automatic backend write here.
    setProductionStore((prev) => {
      const prevEntry = prev[dateKey]?.[mStr]?.[time];
      // Split rows inherit their parent hour's shift when no explicit shift exists.
      let fallbackShift = slot?.shift_id ?? prevEntry?.shift_id ?? 1;
      if (!slot && !prevEntry) {
        const tOwn = toTimelineMinutes(time);
        let parentShift = 1;
        for (const pt of PRODUCTION_TIMES) {
          const tPt = toTimelineMinutes(pt.time);
          if (tPt !== null && tOwn !== null && tPt <= tOwn) parentShift = pt.shift_id;
          else break;
        }
        fallbackShift = parentShift;
      }
      const existing = prevEntry ?? blankEntry(time, fallbackShift);
      return {
        ...prev,
        [dateKey]: {
          ...(prev[dateKey] ?? {}),
          [mStr]: {
            ...(prev[dateKey]?.[mStr] ?? {}),
            [time]: { ...existing, ...patch },
          },
        },
      };
    });
  }, [dateKey, activeMachine, canEdit, markTouched]);

  // ── Shift assignments ────────────────────────────────────────────────────
  const getShiftAssignment = (shiftId: number) =>
    shiftStore[dateKey]?.[shiftId] ?? { supervisor: '', executive: '' };

  const patchShiftAssignment = (shiftId: number, patch: { supervisor?: string; executive?: string }) => {
    if (!canEdit) return;
    // Checkbox save only: shift edits stay in memory (no Save button).
    setShiftStore((prev) => ({
      ...prev,
      [dateKey]: {
        ...(prev[dateKey] ?? {}),
        [shiftId]: { ...getShiftAssignment(shiftId), ...patch },
      },
    }));
  };

  // ── Master-data lookups ──────────────────────────────────────────────────
  const sectionKey = `${String(activeMachine).padStart(2, '0')}`;

  // Bottle dropdown list: only the bottles that HAVE a bottle_configuration row
  // on the machine currently selected (getBottlesForMachine filters the Bottle
  // Master list on that machine's own machine_no/bottle_id rows). A bottle
  // configured on several sections of the same machine appears once, because
  // the lookup is keyed by bottle. Machines without any configuration simply
  // get an empty list rather than another machine's bottles.
  // Bottle dropdown list: alphabetical (A–Z) by the actual bottle name from
  // the database, regardless of weight or bottle size. Applies to every
  // machine tab because this memo re-resolves per activeMachine. The
  // "Select bottle" placeholder stays first (rendered separately in the row).
  const machineBottles = useMemo(
    () => [...getBottlesForMachine(`MAC-${sectionKey}`)].sort((a, b) =>
      String(a.name ?? '').localeCompare(String(b.name ?? ''), undefined, { sensitivity: 'base' })
    ),
    [getBottlesForMachine, sectionKey]
  );

  // Dropdown options for the Hourly Production grid (all four machines). The
  // parent is ALWAYS its own option, and every mapped child is also its own
  // independent option — so a parent with 1, 2 or more children yields all of
  // them as separate choices. Selecting any option saves that bottle's own
  // bottle_id and shows its own name in the hourly row. The parent id/name ride
  // along on child options for search (and for any configuration lookup that
  // still needs the parent); the parent-child mapping, group_id and parent
  // configuration rules stay exactly as they are.
  const bottleOptions = useMemo<BottleOption[]>(() => {
    const opts: BottleOption[] = [];
    const usedIds = new Set<string>();
    const addOption = (option: BottleOption) => {
      if (usedIds.has(option.value)) return;
      usedIds.add(option.value);
      opts.push(option);
    };
    for (const bottle of machineBottles) {
      const parentId = String(bottle.id ?? '').trim();
      if (!parentId) continue;
      const parentName = String(bottle.name ?? '').trim() || parentId;

      // Parent option first, then each mapped child as a separate option.
      addOption({
        key: parentId,
        value: parentId,
        label: parentName,
        parentBottleId: parentId,
        parentBottleName: parentName,
      });
      for (const child of childrenByParent.get(bottle.id) ?? []) {
        const childId = String(child.id ?? '').trim();
        if (!childId) continue;
        addOption({
          key: childId,
          value: childId,
          label: String(child.name ?? '').trim() || childId,
          parentBottleId: parentId,
          parentBottleName: parentName,
        });
      }
    }
    return opts.sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) ||
      a.value.localeCompare(b.value)
    );
  }, [machineBottles, childrenByParent]);

  // Available sections are derived from bottleMasterRecords/machines, which
  // only change when master data reloads, so the per-key result can be cached
  // and shared across rows renders (previously filtered the full record list
  // for every one of the 24 rows on every keypress).
  const sectionsCache = useRef(new Map<string, string[]>());
  useEffect(() => {
    sectionsCache.current.clear();
  }, [bottleMasterRecords, machines]);

  const getAvailableSections = useCallback((bottleId: string, machineNo?: number): string[] => {
    const key = `${machineNo ?? activeMachine}|${bottleId || ''}`;
    const cached = sectionsCache.current.get(key);
    if (cached) return cached;

    const num = machineNo ?? activeMachine;
    const mch = `MAC-${String(num).padStart(2, '0')}`;
    const sections = bottleMasterRecords
      .filter((r) => r.mch === mch && (!bottleId || r.drawingNumber === bottleId))
      .map((r) => String(r.section));
    const unique = [...new Set(sections)];

    let result: string[];
    if (unique.length > 0) {
      result = unique.sort((a, b) => parseInt(a) - parseInt(b));
    } else {
      const machine = machines.find((m) => m.code === mch);
      if (machine && machine.availableSections.length > 0) {
        result = machine.availableSections.map(String);
      } else {
        result = ['5', '6', '7', '8'];
      }
    }
    sectionsCache.current.set(key, result);
    return result;
  }, [activeMachine, bottleMasterRecords, machines]);

  const allDefectNames = useMemo(() => defectGroups.flatMap((g) => g.items), [defectGroups]);

  // The single current entry of this machine and day: only it carries the
  // "+" / "−" buttons, every other filled entry is a finished/closed job entry.
  // Derived from the rows themselves, so it is correct for a freshly extended
  // job, for saved Job IDs, for data reloaded from the backend and for
  // every date.
  const activeEntryTime = useMemo(() => activeJobEntryTime(activeRows), [activeRows]);

  // ── Manual Split Row state ─────────────────────────────────────────────
  // Split rows live in the same productionStore map under their own end-time
  // key ("10:25 AM"). Hourly labels never change; only each row's actual
  // period (previous displayed time → own time) changes, which both restores
  // correctly on delete and drives the duration-aware efficiency below.
  const [splitTarget, setSplitTarget] = useState<string | null>(null);
  const [splitValue, setSplitValue] = useState<string>('');
  const [splitError, setSplitError] = useState<string>('');
  // Which timeline column opened the dialog. Both write the same split row;
  // this only chooses the interval the user sees and types the split point in.
  const [splitSource, setSplitSource] = useState<SplitTimelineSource>('packing');

  const setLayerOutInput = useCallback((shiftId: number, value: string) => {
    if (!canEdit) return;
    const machineKey = String(activeMachine);
    // Restore-safety: this shift's value now belongs to the session until the
    // row save+lock persists it (its period carries the adjusted interval).
    layerOutTouchedRef.current.add(`${dateKey}|${machineKey}|${String(shiftId)}`);
    // The row-checkbox save persists ONE row — the shift-ending one, whose
    // saved interval captures the adjustment. Mark it touched so the save
    // includes this row (and stamps the adjusted period into the payload).
    markTouched(dateKey, machineKey, SHIFT_LAST_HOURLY_KEY[shiftId] ?? '');
    setLayerOutInputs((prev) => ({
      ...prev,
      [dateKey]: {
        ...(prev[dateKey] ?? {}),
        [machineKey]: {
          ...(prev[dateKey]?.[machineKey] ?? {}),
          [String(shiftId)]: value,
        },
      },
    }));
  }, [canEdit, dateKey, activeMachine, markTouched]);

  // Chronological display order: the 24 hourly rows plus any split rows
  // inserted immediately after their parent hour.
  const displayKeys = useMemo(() => getOrderedDisplayKeys(activeRows), [activeRows]);
  // The single source of truth for every displayed/saved interval. It starts
  // from the original key order on every render, so changing a Layer Out Time
  // never adds to a previous adjustment.
  const timelineSlots = useMemo(() => {
    const layerOut = layerOutValuesForDateMachine(
      layerOutInputs,
      dateKey,
      String(activeMachine),
    );
    const carryIn = layerOutCarryInStartMinutes(
      dateKey,
      String(activeMachine),
      productionStore,
      layerOutInputs,
    );
    return buildLayerOutTimeline(displayKeys, layerOut, carryIn, activeRows);
  }, [displayKeys, layerOutInputs, dateKey, activeMachine, productionStore]);
  const durationByKey = useMemo(() => {
    const map: Record<string, number> = {};
    for (const k of displayKeys) {
      const slot = timelineSlots[k];
      map[k] = slot
        ? slot.durationMinutes / 60
        : durationHoursFromEntry(activeRows[k], getDurationHoursForKey(displayKeys, k));
    }
    return map;
  }, [displayKeys, timelineSlots, activeRows]);
  const shiftIdxByKey = useMemo(() => {
    const map: Record<string, number> = {};
    const hourlyShift = new Map<string, number>(PRODUCTION_TIMES.map((pt) => [pt.time, pt.shift_id - 1]));
    for (const k of displayKeys) {
      if (hourlyShift.has(k)) {
        map[k] = hourlyShift.get(k) ?? 0;
      } else {
        // Split rows inherit their parent hour's shift so the shift block
        // (and its background) stays visually contiguous.
        const tOwn = toTimelineMinutes(k);
        let s = 0;
        for (const pt of PRODUCTION_TIMES) {
          const tPt = toTimelineMinutes(pt.time);
          if (tPt !== null && tOwn !== null && tPt <= tOwn) s = pt.shift_id - 1;
          else break;
        }
        const stored = activeRows[k]?.shift_id;
        map[k] = stored ? Math.max(0, Math.min(2, stored - 1)) : s;
      }
    }
    return map;
  }, [displayKeys, activeRows]);
  // Production Timeline is the Packing Timeline shifted back by the Lehr Out
  // minutes applicable to each boundary (previous shift for a start boundary,
  // own shift for a shift-ending end boundary).
  const productionTimeSlots = useMemo(() => {
    const layerOut = layerOutValuesForDateMachine(
      layerOutInputs,
      dateKey,
      String(activeMachine),
    );
    return buildProductionTimeline(
      displayKeys,
      timelineSlots,
      shiftIdxByKey,
      layerOut,
    );
  }, [displayKeys, timelineSlots, shiftIdxByKey, layerOutInputs, dateKey, activeMachine]);
  // Stable read-only view for the split opener so its callback identity (passed
  // to every memoized row) does not change when a production field is typed.
  const productionTimeSlotsRef = useRef<Record<string, ProductionTimeSlot>>({});
  useEffect(() => {
    productionTimeSlotsRef.current = productionTimeSlots;
  }, [productionTimeSlots]);
  // Constant offset between the row's Packing Timeline start and its Production
  // Time start. A split inside a row keeps the delay that was in effect at the
  // row's start (the new split segment is never a shift-ending row), so adding
  // this offset translates a Production Timeline split point into the exact same
  // Packing Timeline boundary — no separate splitting algorithm.
  const splitSourceOffset = useMemo(() => {
    if (!splitTarget || splitSource !== 'production') return null;
    const packingSlot = timelineSlots[splitTarget];
    const productionSlot = productionTimeSlots[splitTarget];
    if (!packingSlot || !productionSlot) return null;
    return packingSlot.startMinutes - productionSlot.startMinutes;
  }, [splitTarget, splitSource, timelineSlots, productionTimeSlots]);
  // Shift-block heights grow with the splits they contain (8 + splits).
  const shiftBlockCounts = useMemo(() => {
    const counts = [0, 0, 0];
    for (const k of displayKeys) counts[shiftIdxByKey[k] ?? 0] += 1;
    return counts;
  }, [displayKeys, shiftIdxByKey]);

  // Mobile-only (<= 767px) display filter: hide blank rows and recalculate
  // shift rowSpans cleanly so tablet (>= 768px) and desktop stay untouched.
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setIsMobileViewport(mq.matches);
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  const visibleDisplayKeys = useMemo(() => {
    if (!isMobileViewport) return displayKeys;
    return displayKeys.filter((time) => {
      const entry = activeRows[time];
      return hasMonitorData(entry) || hasBottleSelection(entry?.bottle_id) || !!entry?.is_locked;
    });
  }, [isMobileViewport, displayKeys, activeRows]);

  const visibleShiftBlockCounts = useMemo(() => {
    if (!isMobileViewport) return shiftBlockCounts;
    const counts = [0, 0, 0];
    for (const k of visibleDisplayKeys) counts[shiftIdxByKey[k] ?? 0] += 1;
    return counts;
  }, [isMobileViewport, shiftBlockCounts, visibleDisplayKeys, shiftIdxByKey]);

  /** Builds the current layer-out-adjusted timeline for any machine row map. */
  const timelineForRows = useCallback((rows: Record<string, QualityHourlyEntry | undefined>) => {
    const ordered = getOrderedDisplayKeys(rows);
    const layerOut = layerOutValuesForDateMachine(
      layerOutInputsRef.current,
      dateKey,
      String(activeMachine),
    );
    const carryIn = layerOutCarryInStartMinutes(
      dateKey,
      String(activeMachine),
      productionStoreRef.current,
      layerOutInputsRef.current,
    );
    return { ordered, slots: buildLayerOutTimeline(ordered, layerOut, carryIn, rows) };
  }, [dateKey, activeMachine]);

  // Split dialog labels: the interval the selected row displays and the exact
  // range the split point must fall inside. Production Timeline uses its own
  // displayed interval; its split point is translated to the matching Packing
  // Timeline boundary by splitSourceOffset before the shared split logic runs.
  const splitDialogTitle = splitTarget
    ? (splitSource === 'production'
        ? (productionTimeSlots[splitTarget]
            ? formatProductionIntervalLabel(
                productionTimeSlots[splitTarget].start,
                productionTimeSlots[splitTarget].end,
              )
            : getIntervalDisplayForKey(displayKeys, splitTarget, activeRows[splitTarget]))
        : (timelineSlots[splitTarget]
            ? formatIntervalDisplayLabel(timelineSlots[splitTarget].start, timelineSlots[splitTarget].end)
            : getIntervalDisplayForKey(displayKeys, splitTarget, activeRows[splitTarget])))
    : '';
  const splitDialogStart = splitTarget
    ? (splitSource === 'production'
        ? (productionTimeSlots[splitTarget]?.start
            ?? timelineSlots[splitTarget]?.start
            ?? getPeriodStartForKey(displayKeys, splitTarget, activeRows[splitTarget])
            ?? splitTarget)
        : (timelineSlots[splitTarget]?.start
            ?? getPeriodStartForKey(displayKeys, splitTarget, activeRows[splitTarget])
            ?? splitTarget))
    : '';
  const splitDialogEnd = splitTarget
    ? (splitSource === 'production'
        ? (productionTimeSlots[splitTarget]?.end
            ?? (() => {
              const tNext = toTimelineMinutes(splitTarget);
              if (tNext === null || splitSourceOffset === null) {
                return splitTarget;
              }
              // The last production boundary that still lands inside this row's
              // Packing Timeline period (shift-ending rows compress differently).
              return formatTimelineMinutes(tNext - splitSourceOffset);
            })())
        : splitTarget)
    : '';

  const openSplitDialog = useCallback((time: string, source: SplitTimelineSource = 'packing') => {
    if (!canEdit) return;
    // Split the interval the row DISPLAYS — [period start, own time) — not
    // the following hour: the row keyed "11:00 AM" shows "10:00 - 11:00 AM",
    // so the split point must lie strictly inside that range.
    const byMachine = productionStoreRef.current?.[dateKey]?.[String(activeMachine)] ?? {};
    const { ordered, slots } = timelineForRows(byMachine);
    const slot = slots[time];
    const startTime = slot?.start ?? getPeriodStartForKey(ordered, time, byMachine[time]);
    // Use the slot's actual minute values so the first row's carry-in interval
    // (e.g. 8:00 AM → 9:00 AM, i.e. −60 → 0 on the timeline) is compared
    // correctly instead of wrapping 8:00 AM to 1380 and rejecting the split.
    const tStart = slot?.startMinutes ?? (startTime ? toTimelineMinutes(startTime) : null);
    const tEnd = slot?.endMinutes ?? toTimelineMinutes(time);
    if (!startTime || tStart === null || tEnd === null || tStart >= tEnd) return;
    setSplitTarget(time);
    setSplitSource(source);
    // Pre-fill with the start time of the period being split, so the user only
    // needs to change the minutes (e.g. 10:00 → 10:15). Production Timeline starts
    // at its own displayed boundary; Packing Timeline keeps its existing one.
    const displayStart = source === 'production'
      ? (productionTimeSlotsRef.current[time]?.start ?? startTime)
      : startTime;
    const tStartClock = parseTimeLabelToMinutes(displayStart);
    if (tStartClock !== null) {
      const hh = Math.floor(tStartClock / 60);
      const mm = tStartClock % 60;
      setSplitValue(`${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
    } else {
      setSplitValue('');
    }
    setSplitError('');
  }, [canEdit, dateKey, activeMachine, timelineForRows]);

  const closeSplitDialog = useCallback(() => {
    setSplitTarget(null);
    setSplitValue('');
    setSplitError('');
    setSplitSource('packing');
  }, []);

  const deleteSplitRow = useCallback((time: string) => {
    if (!canEdit) return;
    if (!isSplitKey(time)) return;
    const mStr = String(activeMachine);
    // Removing the key restores the next hourly row's original period
    // automatically (its period_start falls back to the parent hour).
    // A previously saved split is recorded for explicit backend deletion so
    // the delete persists after Save/Refresh/reload. Job IDs are untouched.
    const savedEntry = productionStoreRef.current?.[dateKey]?.[mStr]?.[time];
    const deletedGroup = (savedEntry?.split_group_id ?? '').trim();
    // Deleting a row is a modification like any other: a locked split can
    // never be dropped (the backend rejects it, so refusing here only avoids
    // staging a save that is guaranteed to fail).
    if (savedEntry?.is_locked) {
      toast.error('This row is locked and cannot be edited.');
      return;
    }
    // A row that was ever persisted carries its DB entry_id: only such a
    // delete needs a backend call. The follower's original group is captured
    // too so a failed delete can be rolled back completely below.
    const wasPersisted = !!savedEntry?.entry_id;
    let followerRestore: { key: string; group: string } | null = null;
    if (wasPersisted) {
      const byDate = deletedSplitsRef.current[dateKey] ?? (deletedSplitsRef.current[dateKey] = {});
      const byMachine = byDate[mStr] ?? (byDate[mStr] = new Set<string>());
      byMachine.add(time);
    }
    if (deletedGroup) {
      const preOrdered = getOrderedDisplayKeys(productionStoreRef.current?.[dateKey]?.[mStr] ?? {});
      const followerKey = preOrdered[preOrdered.indexOf(time) + 1];
      const follower = followerKey ? productionStoreRef.current?.[dateKey]?.[mStr]?.[followerKey] : undefined;
      if (follower && followerKey && !follower.is_locked
        && (follower.split_group_id ?? '').trim() === deletedGroup) {
        followerRestore = { key: followerKey, group: deletedGroup };
      }
    }
    setProductionStore((prev) => {
      const byMachine = prev[dateKey]?.[mStr] ?? {};
      if (!(time in byMachine)) return prev;
      const nextByMachine = { ...byMachine };
      delete nextByMachine[time];
      // The split's group dies with it: the following hourly row covers the
      // whole hour again, so a stale group there would group unrelated hours.
      // Only the group of THIS split is cleared — any other group is kept.
      const withDeleted = getOrderedDisplayKeys({ ...nextByMachine, [time]: savedEntry });
      const ordered = getOrderedDisplayKeys(nextByMachine);
      const followerKey = ordered[withDeleted.indexOf(time)];
      const follower = followerKey ? nextByMachine[followerKey] : undefined;
      // Deleting the FIRST displayed row makes the follower the new first row.
      // When that follower is a pre-9 AM split, stampSplitPeriods preserves its
      // stored period_start — which still points at the deleted row's split
      // point (e.g. 8:10 instead of 8:00). The deleted row's start is the true
      // start of the merged period, so carry it over before re-stamping.
      if (withDeleted[0] === time && followerKey && followerKey !== time
        && isPreDayStartSplitKey(followerKey) && savedEntry?.period_start
        && nextByMachine[followerKey]) {
        nextByMachine[followerKey] = {
          ...nextByMachine[followerKey],
          period_start: savedEntry.period_start,
        };
      }
      // A locked follower keeps its stored group untouched — clearing it would
      // be an edit the backend rejects. The group is grouping/history only, so
      // leaving it in place costs nothing except that one cosmetic label.
      if (follower && followerKey && deletedGroup && !follower.is_locked
        && (follower.split_group_id ?? '').trim() === deletedGroup) {
        nextByMachine[followerKey] = { ...follower, split_group_id: '' };
        markTouched(dateKey, mStr, followerKey);
      }
      // Re-stamping restores the next hourly row's original period.
      return { ...prev, [dateKey]: { ...(prev[dateKey] ?? {}), [mStr]: stampSplitPeriods(nextByMachine) } };
    });
    const byDateTouched = touchedTimes.current[dateKey]?.[mStr];
    if (byDateTouched) delete byDateTouched[time];
    // Auto-save the deletion immediately: the Save button is gone, so a
    // staged delete must reach the backend right now or it would silently
    // reappear on the next refresh. The payload carries ONLY this row's
    // deleted_splits entry — no hourly rows and no shift writes — so no other
    // row is resent, overwritten or recreated. The committed day state in the
    // response proves the row is gone; on any failure the optimistic local
    // delete is rolled back so the UI never shows a delete that did not
    // persist.
    if (wasPersisted && savedEntry) {
      void (async () => {
        const result = await qualityRepository.save(dateKey, {}, {}, {
          deletedSplits: { [mStr]: [time] },
          clientId: qualityClientId,
        });
        const stillPresent = !!result.hourly?.[mStr]?.[time];
        if (result.ok && !stillPresent) {
          deletedSplitsRef.current[dateKey]?.[mStr]?.delete(time);
          return;
        }
        setProductionStore((prev) => {
          const byMachine = prev[dateKey]?.[mStr] ?? {};
          if (time in byMachine) return prev;
          const restored = { ...byMachine, [time]: savedEntry };
          if (followerRestore && restored[followerRestore.key]) {
            restored[followerRestore.key] = {
              ...restored[followerRestore.key],
              split_group_id: followerRestore.group,
            };
          }
          return {
            ...prev,
            [dateKey]: { ...(prev[dateKey] ?? {}), [mStr]: stampSplitPeriods(restored) },
          };
        });
        toast.error(result.error ?? 'The row could not be deleted from the server.');
      })();
    }
  }, [canEdit, dateKey, activeMachine]);

  const confirmSplit = useCallback(() => {
    if (!splitTarget || !canEdit) return;
    const mStr = String(activeMachine);
    const rowsNow = productionStoreRef.current?.[dateKey]?.[mStr] ?? {};
    // The split point must lie strictly inside the row's DISPLAYED period
    // ([period start, own time)) — the same interval the Time column shows,
    // including a Layer Out Time adjustment.
    const { ordered, slots } = timelineForRows(rowsNow);
    const slot = slots[splitTarget];
    const startTime = slot?.start
      ?? getPeriodStartForKey(ordered, splitTarget, rowsNow[splitTarget]);
    // The slot's startMinutes is already in timeline coordinates, which keeps
    // the first row's carry-in span (8:00 AM → 9:00 AM = −60 → 0) comparable.
    const tParent = slot?.startMinutes ?? (startTime ? toTimelineMinutes(startTime) : null);
    // Use the slot's actual end: a pre-9 AM split row sits at negative
    // timeline minutes, so its clock key (e.g. 8:35 AM → 1435) must not be
    // compared directly with the negative start.
    const tNext = slot?.endMinutes ?? toTimelineMinutes(splitTarget);
    if (!startTime || tParent === null || tNext === null || tParent >= tNext) {
      setSplitError('This hour cannot be split.');
      return;
    }
    // Accept "10:25 AM" labels or "10:25" 24h values from <input type="time">.
    let candidate = splitValue.trim();
    if (/^\d{1,2}:\d{2}$/.test(candidate)) {
      const [hh, mm] = candidate.split(':').map(Number);
      const ap = hh < 12 ? 'AM' : 'PM';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      candidate = `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
    }
    const tSplit = toTimelineMinutes(candidate);
    const splitFromProduction = splitSource === 'production';
    if (tSplit === null) {
      setSplitError(splitFromProduction
        ? `Enter a time between ${splitDialogStart} and ${splitDialogEnd} (e.g. 10:25 AM).`
        : `Enter a time between ${startTime} and ${splitTarget} (e.g. 10:25 AM).`);
      return;
    }
    // Both timelines share ONE split row. A Production Timeline split point is
    // translated to the matching Packing Timeline boundary with the row's
    // constant start offset; Packing Timeline keeps its existing direct split.
    // The row creation, inheritance, grouping and period stamping below are
    // exactly the same code path for both columns.
    let packingCandidate = candidate;
    if (splitFromProduction) {
      if (splitSourceOffset === null) {
        setSplitError('This hour cannot be split.');
        return;
      }
      const tPackingSplit = alignSplitMinuteToInterval(
        tSplit + splitSourceOffset,
        tParent,
        tNext,
      );
      if (!(tPackingSplit > tParent && tPackingSplit < tNext)) {
        setSplitError(`Pick a time strictly between ${splitDialogStart} and ${splitDialogEnd}.`);
        return;
      }
      packingCandidate = formatTimelineMinutes(tPackingSplit);
    } else {
      const tPackingSplit = alignSplitMinuteToInterval(tSplit, tParent, tNext);
      if (!(tPackingSplit > tParent && tPackingSplit < tNext)) {
        setSplitError(`Pick a time strictly between ${startTime} and ${splitTarget}.`);
        return;
      }
      packingCandidate = formatTimelineMinutes(tPackingSplit);
    }
    const splitKey = formatMinutesToLabel(parseTimeLabelToMinutes(packingCandidate) ?? 0);
    const existsLocal = rowsNow[splitKey];
    if (existsLocal || PRODUCTION_TIME_SET.has(splitKey)) {
      setSplitError(`${splitKey} already exists — pick a different minute.`);
      return;
    }
    const parentSlot = PRODUCTION_TIMES.find((pt) => pt.time === splitTarget);
    const parentEntry = rowsNow[splitTarget];
    const shiftId = parentEntry?.shift_id ?? parentSlot?.shift_id ?? 1;
    markTouched(dateKey, mStr, splitKey);
    // A split is a continuation of the selected row's job, never a new job:
    // the new row inherits the selected row's Job ID, bottle and production
    // values (editable afterwards), while no other row's Job ID is created or
    // changed. Its period is [period start → split]; the selected row's period
    // becomes [split → own time] by ordering. Efficiency then uses each row's
    // own duration.
    //
    // Split Group ID: both time segments of this split (the new split row and
    // the selected hourly row) carry the same logical group id while each
    // keeps its own unique entry_id and row. The id is grouping/history only
    // and never influences jobs, calculations or reports. Ids are sequential
    // per day + machine (SG001, SG002, …), reusing neither an id already in
    // use nor one pending deletion.
    const parentGroup = (parentEntry?.split_group_id ?? '').trim();
    const usedGroups = new Set<string>();
    for (const e of Object.values(rowsNow)) {
      const g = (e?.split_group_id ?? '').trim();
      if (g) usedGroups.add(g);
    }
    // A split row already belongs to a group; carving another segment out of
    // it stays inside that same logical group instead of starting a second one.
    let seq = 1;
    let newGroup = parentGroup;
    while (!newGroup && seq < 1000) {
      const candidate = `SG${String(seq).padStart(3, '0')}`;
      if (!usedGroups.has(candidate)) {
        newGroup = candidate;
        break;
      }
      seq += 1;
    }
    const base = parentEntry ?? blankEntry(splitTarget, shiftId);
    const splitEntry: QualityHourlyEntry = {
      ...base,
      packing_category: [...(base.packing_category ?? [])],
      packing_category_2: [...(base.packing_category_2 ?? [])],
      packing_category_3: [...(base.packing_category_3 ?? [])],
      defect_ids: [...(base.defect_ids ?? [])],
      entry_id: '',
      report_id: dateKey,
      machine_no: activeMachine,
      shift_id: shiftId,
      production_time: splitKey,
      period_start: startTime,
      period_end: splitKey,
      split_group_id: newGroup,
      // A split segment is a NEW row: it is created unlocked even when the
      // hour it was carved out of was locked (the parent row itself is never
      // modified by a split).
      is_locked: false,
    };
    const pendingDeleted = deletedSplitsRef.current[dateKey]?.[mStr];
    if (pendingDeleted) pendingDeleted.delete(splitKey);
    // The selected hourly row is the split's second segment: stamp the same
    // group on it now (marked dirty so it persists) when it already exists and
    // is not locked (a locked row is never edited — it keeps its stored group).
    // When it does not exist yet, buildSavePayload attaches this split's group
    // to it at save time instead — no extra row is ever created here.
    if (parentEntry && !parentEntry.is_locked && !(parentEntry.split_group_id ?? '').trim()) {
      markTouched(dateKey, mStr, splitTarget);
    }
    setProductionStore((prev) => {
      const byMachine = prev[dateKey]?.[mStr] ?? {};
      if (byMachine[splitKey]) return prev;
      const withNext: Record<string, QualityHourlyEntry> = { ...byMachine, [splitKey]: splitEntry };
      const existingParent = withNext[splitTarget];
      if (existingParent && !existingParent.is_locked && !(existingParent.split_group_id ?? '').trim()) {
        withNext[splitTarget] = { ...existingParent, split_group_id: newGroup };
      }
      const nextByMachine = stampSplitPeriods(withNext);
      return {
        ...prev,
        [dateKey]: {
          ...(prev[dateKey] ?? {}),
          [mStr]: nextByMachine,
        },
      };
    });
    closeSplitDialog();
    toast.success(splitFromProduction
      ? `Split ${splitDialogTitle} at ${formatTimelineMinutes(tSplit)} (${newGroup})`
      : `Split ${formatIntervalDisplayLabel(startTime, splitTarget)} at ${splitKey} (${newGroup})`);
  }, [splitTarget, splitValue, canEdit, dateKey, activeMachine, markTouched, closeSplitDialog, timelineForRows, splitSource, splitSourceOffset, splitDialogStart, splitDialogEnd, splitDialogTitle]);

  // ── Row lock (Machine 1–4 tables only) ─────────────────────────────────
  // The lock lives in the DATABASE (hourly_production.is_locked), never in
  // local component state: Refresh, a new session and a second browser all
  // show the same flag, and every write API independently rejects a locked
  // row with "This row is locked and cannot be edited." — so the protection
  // holds even when this client is bypassed.
  //
  // Toggling calls the dedicated one-row lock endpoint, which writes ONLY that
  // row's flag: no day reload, no save of any other row and no other field of
  // this row is touched, so no calculation, Job ID, split or styling logic
  // runs. Exactly one row's own store entry is patched (optimistically, and
  // rolled back if the server refuses), so only that row re-renders.
  //
  // Performance: the checkbox flips synchronously BEFORE any network call, so
  // the UI responds instantly even when the save+lock round-trips take
  // seconds. The in-flight guard is a per-row ref (no state), so toggling one
  // row never re-renders or blocks any other row.
  const lockBusyRef = useRef<Set<string>>(new Set());

  const toggleRowLock = useCallback((time: string, entry?: QualityHourlyEntry) => {
    if (!canEdit) return;
    // Column-level lock guard: while the Lock checkbox below is checked, no
    // row checkbox may change state. The stored rows are untouched.
    if (columnLocked) {
      toast.error('Checkbox column is locked — unlock the Lock checkbox below to change rows.');
      return;
    }
    const mStr = String(activeMachine);
    const rowKey = `${dateKey}|${mStr}|${time}`;
    if (lockBusyRef.current.has(rowKey)) return;
    const cur = productionStoreRef.current?.[dateKey]?.[mStr]?.[time] ?? entry;
    // The row has to exist locally to be locked — the grid always carries one
    // entry per slot once the day is loaded.
    if (!cur) return;
    const next = !(cur.is_locked ?? false);
    // Checkbox save: checking an edited row (new job OR extended job) saves
    // that SINGLE row first through the backend API, then locks only if the
    // save succeeds. New jobs get their backend-generated Job ID (V…); extended
    // rows keep their existing Job ID via the payload. Only this row is sent —
    // never the full table. On any failure the checkbox flip is reverted so a
    // row is never falsely marked as saved.
    const isTouched = next && !!touchedTimes.current[dateKey]?.[mStr]?.[time];
    const patchLock = (value: boolean) => {
      setProductionStore((prev) => {
        const existing = prev[dateKey]?.[mStr]?.[time];
        if (!existing) return prev;
        if (existing.is_locked === value) return prev;
        return {
          ...prev,
          [dateKey]: {
            ...(prev[dateKey] ?? {}),
            [mStr]: {
              ...(prev[dateKey]?.[mStr] ?? {}),
              [time]: { ...existing, is_locked: value },
            },
          },
        };
      });
    };
    if (next && isTouched) {
      // Optimistic flip: the checkbox checks immediately without waiting for
      // the API. The single-row save + lock below run asynchronously; on any
      // failure the flip is reverted with the existing error message.
      patchLock(true);
      lockBusyRef.current.add(rowKey);
      void (async () => {
        try {
          const store = productionStoreRef.current;
          const payload = buildSavePayload(dateKey, store, touchedTimes.current[dateKey], true);
          const machinePayload = payload[mStr];
          if (!machinePayload || !machinePayload[time]) {
            patchLock(false);
            toast.error('Could not prepare row data for saving.');
            return;
          }
          // Single-row save only: just this machine + time slot (matched by
          // the backend on machine + production_time / entry_id). No shift
          // writes, no other-row deletions, no day reload — the response's
          // full-day state is used ONLY to backfill this row's ids below.
          // Save and lock are combined into one request to avoid an extra
          // round-trip; the backend applies the lock in the same transaction.
          const rowPayload: Record<string, Record<string, QualityHourlyEntry>> = {
            [mStr]: {
              [time]: machinePayload[time],
            },
          };
          const touchedNow = touchedTimes.current[dateKey];
          const seq = touchedNow?.[mStr]?.[time];
          const result = await qualityRepository.save(dateKey, rowPayload, {}, {
            lockTimes: { [mStr]: [time] },
            clientId: qualityClientId,
          });
          if (!result.ok) {
            patchLock(false);
            toast.error(result.error ?? 'Save failed. Row not locked.');
            return;
          }
          const unconfirmed = unconfirmedBottleRows(rowPayload, result.hourly);
          if (unconfirmed.length > 0) {
            patchLock(false);
            toast.error('Save failed — row not locked.');
            return;
          }
          // Backfill ONLY this row's DB-generated ids and confirmed lock state,
          // keeping the operator's values. No full-table merge, no period
          // re-stamp, no other row is touched so memoized rows skip re-render.
          const savedEntry = result.hourly?.[mStr]?.[time];
          if (savedEntry) {
            setProductionStore((prev) => {
              const prevEntry = prev[dateKey]?.[mStr]?.[time];
              if (!prevEntry) return prev;
              const mergedEntry: QualityHourlyEntry = {
                ...prevEntry,
                entry_id: savedEntry.entry_id || prevEntry.entry_id || '',
                report_id: savedEntry.report_id || prevEntry.report_id || '',
                job_id: savedEntry.job_id || prevEntry.job_id || '',
                split_group_id: savedEntry.split_group_id || prevEntry.split_group_id || '',
                is_locked: savedEntry.is_locked ?? true,
              };
              if (
                mergedEntry.entry_id === prevEntry.entry_id &&
                mergedEntry.report_id === prevEntry.report_id &&
                mergedEntry.job_id === prevEntry.job_id &&
                mergedEntry.split_group_id === prevEntry.split_group_id &&
                mergedEntry.is_locked === prevEntry.is_locked
              ) {
                return prev;
              }
              return {
                ...prev,
                [dateKey]: {
                  ...(prev[dateKey] ?? {}),
                  [mStr]: {
                    ...(prev[dateKey]?.[mStr] ?? {}),
                    [time]: mergedEntry,
                  },
                },
              };
            });
          }
          // Clear ONLY this row's touched mark (when it was not re-edited
          // mid-flight), so a concurrent edit is never dropped.
          const byDateTouched = touchedTimes.current[dateKey];
          if (byDateTouched && seq) {
            if (byDateTouched[mStr]?.[time] === seq) {
              delete byDateTouched[mStr][time];
            }
          }
          if (!(result.hourly?.[mStr]?.[time]?.is_locked ?? false)) {
            patchLock(false);
            toast.error('The row was saved, but the lock could not be confirmed.');
            return;
          }
          toast.success(`Row ${time} saved and locked.`);
        } catch (err: any) {
          patchLock(false);
          toast.error(err?.message ?? 'Save+Lock failed.');
        } finally {
          lockBusyRef.current.delete(rowKey);
        }
      })();
      return;
    }
    // Pure lock/unlock path: untouched rows and every unlock. No row data is
    // written here — only the is_locked flag via the dedicated endpoint.
    // Optimistic flip, reverted on failure.
    patchLock(next);
    lockBusyRef.current.add(rowKey);
    void qualityRepository
      .setRowLock({
        dateKey,
        machineNo: activeMachine,
        productionTime: time,
        isLocked: next,
        clientId: qualityClientId,
      })
      .then((res) => {
        if (!res.ok) {
          // The database still holds the previous state — undo the flip.
          patchLock(!next);
          toast.error(res.error ?? 'The row lock could not be saved.');
          return;
        }
        toast.success(next ? `Row ${time} locked.` : `Row ${time} unlocked.`);
      })
      .finally(() => {
        lockBusyRef.current.delete(rowKey);
      });
  }, [canEdit, dateKey, activeMachine, columnLocked]);

  // Bottle name shown as plain text next to a picked bottle. Resolved from the
  // full Bottle Master list (a bottle id is machine independent), so an entry
  // whose bottle is no longer configured on this machine still shows its name.
  // A parent id resolves to the parent's own name; a child id resolves to that
  // child's own name. The parent is no longer overwritten with a child's name.
  const bottleNameById = useMemo(() => {
    const byId = new Map<string, string>();
    for (const b of bottles) byId.set(b.id, b.name);
    for (const children of childrenByParent.values()) {
      for (const child of children) {
        const id = String(child.id ?? '').trim();
        const name = String(child.name ?? '').trim();
        if (id && name) byId.set(id, name);
      }
    }
    return byId;
  }, [bottles, childrenByParent]);

  // Delete (−) remains only on the current/latest entry of the running job.
  const isActiveEntryTime = useCallback((time: string): boolean => {
    const machineKey = String(activeMachine);
    const rows = productionStoreRef.current?.[dateKey]?.[machineKey] ?? {};
    return time === activeJobEntryTime(rows);
  }, [dateKey, activeMachine]);

  // "+" is shown/allowed when the immediately upcoming hourly slot has no entry.
  const canExtendFromTime = useCallback((time: string, rows?: Record<string, QualityHourlyEntry | undefined>): boolean => {
    const machineKey = String(activeMachine);
    const byMachine = rows ?? (productionStoreRef.current?.[dateKey]?.[machineKey] ?? {});
    const source = byMachine[time];
    if (!hasBottleSelection(source?.bottle_id)) return false;
    const nextSlot = getNextHourlySlot(time);
    if (!nextSlot) return false;
    return !hasBottleSelection(byMachine[nextSlot]?.bottle_id);
  }, [dateKey, activeMachine]);

  // Applies a confirmed bottle pick using the existing job-change logic
  // unchanged: a new job starts with no Job ID; the backend issues one on save.
  const applySelectBottle = useCallback((time: string, bottleId: string) => {
    if (!canEdit) return;
    const machineKey = String(activeMachine);
    const slot = PRODUCTION_TIMES.find((pt) => pt.time === time);
    // A locked row is never edited — not even by a confirmed bottle change.
    if (productionStoreRef.current?.[dateKey]?.[machineKey]?.[time]?.is_locked) return;

    markTouched(dateKey, machineKey, time);
    // Checkbox save only: no automatic backend write here.

    setProductionStore((prev) => {
      const prevBase = prev[dateKey]?.[machineKey]?.[time];
      // Locked rows are never written, not even by a confirmed job change.
      if (prevBase?.is_locked) return prev;
      const base = prevBase ?? blankEntry(time, slot?.shift_id ?? 1);
      return {
        ...prev,
        [dateKey]: {
          ...(prev[dateKey] ?? {}),
          [machineKey]: {
            ...(prev[dateKey]?.[machineKey] ?? {}),
            [time]: {
              ...base,
              // A new job: no Job ID yet, the backend issues one on save.
              job_id: '',
              bottle_id: bottleId,
            },
          },
        },
      };
    });
  }, [dateKey, activeMachine, canEdit, markTouched]);

  // Pick the bottle of a blank row, which starts the job. The bottle of a row
  // that already carries one is fixed: that entry is only extended with "+"
  // (same Job ID) or removed with "−" (a brand-new job is started instead).
  // A non-empty pick changes the JOB, so it is staged for confirmation and
  // applied only after the user clicks Yes — never before.
  const selectBottle = useCallback((time: string, bottleId: string) => {
    if (!canEdit) return;
    const machineKey = String(activeMachine);
    const existingEntry = productionStoreRef.current?.[dateKey]?.[machineKey]?.[time];
    // A job entry never changes its bottle: it is either current (buttons only)
    // or a historical/closed entry (read-only). Both are handled elsewhere.
    // A locked row never changes anything — the backend rejects it anyway.
    if (existingEntry?.bottle_id || existingEntry?.is_locked) return;
    if (!bottleId) {
      patchEntry(time, {
        bottle_id: '',
        weight_front: '',
        weight_middle: '',
        weight_rear: '',
        speed_per_min: '',
        job_id: '',
      });
      return;
    }
    setPendingJobChange({ kind: 'select', time, bottleId });
  }, [dateKey, activeMachine, patchEntry, canEdit]);

  // Copy a filled row down to the next empty slot. Only the current entry of the

  // running job may do this, so a job that a later entry has already extended —
  // or that a later job has replaced — can never be extended again. The row's
  // job_id is preserved (a copied row CONTINUES the same job) and the entry it
  // was copied from immediately becomes a read-only previous entry. If all 24
  // slots of the day are full, the final 8 AM row extends the same job into the
  // next day's first row — crossing the day boundary never starts a new job.
  const copyRowDown = useCallback((time: string) => {
    if (!canEdit) return;
    if (!(canExtendFromTime(time) || isActiveEntryTime(time))) return;
    // Target the continuation row from the ACTUAL display timeline, never from
    // an array position. Every row's own key is the END of its interval (hourly
    // rows and split segments alike), so the next row strictly after the
    // source in display order is the one the job continues into — including a
    // split segment carved out of the next hour and the pre-9 AM carry-in split
    // rows displayed above 9 AM.
    // Checkbox save only: the extended row stays in memory until its checkbox is checked.
    setProductionStore((prev) => {
      const machineKey = String(activeMachine);
      const source = prev[dateKey]?.[machineKey]?.[time];
      if (!source?.bottle_id) return prev;
      const markRow = (date: string, mKey: string, tKey: string) => {
        markTouched(date, mKey, tKey);
      };
      const byMachine = prev[dateKey]?.[machineKey] ?? {};
      const orderedKeys = getOrderedDisplayKeys(byMachine);
      const sourceIndex = orderedKeys.indexOf(time);
      const rowsAfter = (): string[] =>
        sourceIndex >= 0 ? orderedKeys.slice(sourceIndex + 1) : [];
      for (const nextTime of rowsAfter()) {
        const target = byMachine[nextTime];
        // A locked slot is never written into — it would be an edit the
        // backend rejects. Keep looking for the next free, unlocked slot.
        if (!target?.bottle_id && !target?.is_locked) {
          markRow(dateKey, machineKey, nextTime);
          // The extended row continues the same job (same Job ID via spread);
          // periods are re-stamped so the target keeps its own duration.
          // A "+" extension is a NEW hour, never part of the source's split:
          // the source's group is not inherited. A split row that is itself
          // the continuation keeps its own group so the split stays paired.
          const hourlySlot = PRODUCTION_TIMES.find((pt) => pt.time === nextTime);
          const nextByMachine = stampSplitPeriods({
            ...byMachine,
            [nextTime]: {
              ...source,
              packing_category: [...(source.packing_category ?? [])],
              packing_category_2: [...(source.packing_category_2 ?? [])],
              packing_category_3: [...(source.packing_category_3 ?? [])],
              defect_ids: [...(source.defect_ids ?? [])],
              production_time: nextTime,
              entry_id: target?.entry_id ?? '',
              shift_id: target?.shift_id ?? hourlySlot?.shift_id ?? source.shift_id,
              split_group_id: (target?.split_group_id ?? '').trim(),
              // QC values belong to the source hour only; a "+" extension is
              // a new hour and must not inherit them.
              qc_hold: 0,
              sqc: '',
              num: '',
              // New rows are always created unlocked, even when the row they
              // were copied from is locked.
              is_locked: false,
            },
          });
          return {
            ...prev,
            [dateKey]: {
              ...(prev[dateKey] ?? {}),
              [machineKey]: nextByMachine,
            },
          };
        }
      }
      // No row starts after the source: it is the final interval of the
      // production day, so the continuation belongs to the next day's first
      // slot. Derived from display order, not from the source's array index.
      const isLastTimeline = sourceIndex === orderedKeys.length - 1;
      if (isLastTimeline) {
        const nextDate = new Date(`${dateKey}T00:00:00`);
        nextDate.setDate(nextDate.getDate() + 1);
        const nextDateKey = toIso(nextDate);
        const firstTime = PRODUCTION_TIMES[0].time;
        const firstShiftId = PRODUCTION_TIMES[0].shift_id;
        // Never overwrite an existing job in the next day's first slot, and
        // never write into a row that was locked on that other date.
        const nextDayFirst = prev[nextDateKey]?.[machineKey]?.[firstTime];
        if (nextDayFirst?.bottle_id || nextDayFirst?.is_locked) return prev;
        continuationDates.current[nextDateKey] = true;
        markRow(nextDateKey, machineKey, firstTime);
        const nextDayByMachine = stampSplitPeriods({
          ...(prev[nextDateKey]?.[machineKey] ?? {}),
          [firstTime]: {
            ...source,
            packing_category: [...(source.packing_category ?? [])],
            packing_category_2: [...(source.packing_category_2 ?? [])],
            packing_category_3: [...(source.packing_category_3 ?? [])],
            defect_ids: [...(source.defect_ids ?? [])],
            production_time: firstTime,
            report_id: nextDateKey,
            entry_id: '',
            shift_id: firstShiftId,
            split_group_id: '',
            // QC values belong to the source hour only; a "+" extension is
            // a new hour and must not inherit them.
            qc_hold: 0,
            sqc: '',
            num: '',
            // The continuation row starts unlocked like any other new row.
            is_locked: false,
          },
        });
        return {
          ...prev,
          [nextDateKey]: {
            ...(prev[nextDateKey] ?? {}),
            [machineKey]: nextDayByMachine,
          },
        };
      }
      return prev;
    });
  }, [dateKey, activeMachine, canEdit, markTouched, canExtendFromTime, isActiveEntryTime]);

  // Applies a confirmed "−" removal as a PERMANENT row delete: the row's
  // database record is dropped through the backend API and auto-saved right
  // away (there is no Save button), the row leaves the table immediately,
  // and a refused delete is rolled back locally so the table never shows a
  // deletion that did not persist. Only THIS row's deleted_splits entry is
  // sent — no hourly rows, no shift writes — so no other row, Job ID or
  // shift assignment is touched.
  const applyRemoveBottle = useCallback((time: string) => {
    if (!canEdit) return;
    const mStr = String(activeMachine);
    const savedEntry = productionStoreRef.current?.[dateKey]?.[mStr]?.[time];
    if (!savedEntry) return;
    // Locked rows are rejected by the backend (409), so refusing here only
    // avoids an optimistic removal that is guaranteed to fail.
    if (savedEntry.is_locked) {
      toast.error('This row is locked and cannot be edited.');
      return;
    }
    const ordered = getOrderedDisplayKeys(productionStoreRef.current?.[dateKey]?.[mStr] ?? {});
    const rowLabel = getIntervalDisplayForKey(ordered, time, savedEntry);
    // A row that was ever persisted carries its DB entry_id: only such a
    // delete needs a backend call. A row that was never saved exists only
    // locally, so the local removal IS its deletion.
    const wasPersisted = !!savedEntry.entry_id;
    if (wasPersisted) {
      const byDate = deletedSplitsRef.current[dateKey] ?? (deletedSplitsRef.current[dateKey] = {});
      const byMachine = byDate[mStr] ?? (byDate[mStr] = new Set<string>());
      byMachine.add(time);
    }
    // Optimistic removal: the row leaves the table right away. Hourly slots
    // remain as empty grid rows (the 24-slot grid is structural) while split
    // rows disappear entirely; re-stamping derives the rows below their new
    // periods from the new ordering so durations stay exact.
    setProductionStore((prev) => {
      const byMachine = prev[dateKey]?.[mStr] ?? {};
      if (!(time in byMachine)) return prev;
      const nextByMachine = { ...byMachine };
      delete nextByMachine[time];
      return { ...prev, [dateKey]: { ...(prev[dateKey] ?? {}), [mStr]: stampSplitPeriods(nextByMachine) } };
    });
    // This row is no longer an edit to save: its deletion already travels on
    // its own request below (mirrors deleteSplitRow).
    const byDateTouched = touchedTimes.current[dateKey]?.[mStr];
    if (byDateTouched) delete byDateTouched[time];
    if (!wasPersisted) {
      toast.success(`Row ${rowLabel} deleted.`);
      return;
    }
    void (async () => {
      const result = await qualityRepository.save(dateKey, {}, {}, {
        deletedSplits: { [mStr]: [time] },
        clientId: qualityClientId,
      });
      // The backend always echoes the full day grid, so a deleted hourly slot
      // comes back as an EMPTY default entry: the row counts as gone only
      // when the response carries no persisted id and no data for it.
      const respEntry = result.hourly?.[mStr]?.[time];
      const stillThere = !!respEntry?.entry_id || hasMonitorData(respEntry);
      deletedSplitsRef.current[dateKey]?.[mStr]?.delete(time);
      if (result.ok && !stillThere) {
        toast.success(`Row ${rowLabel} deleted.`);
        return;
      }
      // Nothing was deleted — restore the row so the table never shows a
      // delete that did not persist.
      setProductionStore((prev) => {
        const byMachine = prev[dateKey]?.[mStr] ?? {};
        if (time in byMachine) return prev;
        return {
          ...prev,
          [dateKey]: { ...(prev[dateKey] ?? {}), [mStr]: stampSplitPeriods({ ...byMachine, [time]: savedEntry }) },
        };
      });
      toast.error(result.error ?? 'The row could not be deleted from the server.');
    })();
  }, [canEdit, dateKey, activeMachine]);

  // Remove an entry PERMANENTLY: the row's database record is deleted (not merely
  // cleared) via the backend and auto-saved, so it stays gone after refresh.
  // Because this cannot be undone, it is staged for confirmation and applied only
  // after the user clicks Yes. Allowed when "+" is available for the entry.
  const removeBottle = useCallback((time: string) => {
    if (!canEdit) return;
    if (!(canExtendFromTime(time) || isActiveEntryTime(time))) return;
    setPendingJobChange({ kind: 'remove', time });
  }, [canEdit, canExtendFromTime, isActiveEntryTime]);

  /** User clicked Yes: apply the staged bottle/job change. */
  const confirmJobChange = useCallback(() => {
    const pending = pendingJobChange;
    setPendingJobChange(null);
    if (!pending) return;
    if (pending.kind === 'select') {
      applySelectBottle(pending.time, pending.bottleId);
    } else {
      applyRemoveBottle(pending.time);
    }
  }, [pendingJobChange, applySelectBottle, applyRemoveBottle]);

  /** User clicked No: discard the staged change, keeping the previous bottle/JOB. */
  const cancelJobChange = useCallback(() => {
    setPendingJobChange(null);
  }, []);

  // ── Derived calculation helpers (shared by display, export, and save payload) ─
  const gobCountFor = useCallback((machineNo: number): number =>
    machines.find((m) => m.code === `MAC-${String(machineNo).padStart(2, '0')}`)?.gobCount ??
    (DB_MACHINE_MASTER.find((m) => m.machine_no === machineNo)?.gob_type === '3-gob' ? 3 : 2),
    [machines]);

  const calcBottlesInNosFor = useCallback((e?: QualityHourlyEntry): string => calcBottlesInNos(e), []);

  const calcEffFor = useCallback(
    (e?: QualityHourlyEntry, machineNo?: number, durationHours = 1): string =>
      calcEffForEntry(e, machineNo === undefined ? 0 : gobCountFor(machineNo), durationHours),
    [gobCountFor]
  );

  const calcRowAvgFor = useCallback((e: QualityHourlyEntry | undefined, machineNo: number): string =>
    calcRowAverage(e, gobCountFor(machineNo)),
    [gobCountFor]);

  // Memoized day summary stats. Recompute only when the active machine's rows
  // actually change, instead of re-scanning all 24 slots on every render and
  // each keypress.
  const dayAvgs = useMemo(() => {
    const collect = (field: 'weight_front' | 'weight_middle' | 'weight_rear'): string => {
      const vals: number[] = [];
      for (const k of displayKeys) {
        const v = parseFloat(activeRows[k]?.[field] ?? '');
        if (!isNaN(v)) vals.push(v);
      }
      return vals.length ? (vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1) : '';
    };
    const avgVals: number[] = [];
    for (const k of displayKeys) {
      const v = parseFloat(calcRowAvgFor(activeRows[k], activeMachine));
      if (!isNaN(v)) avgVals.push(v);
    }
    return {
      front: collect('weight_front'),
      middle: collect('weight_middle'),
      rear: collect('weight_rear'),
      avg: avgVals.length ? (avgVals.reduce((s, v) => s + v, 0) / avgVals.length).toFixed(1) : '',
    };
  }, [activeRows, activeMachine, calcRowAvgFor, displayKeys]);

  const stats = useMemo(() => {
    let totalCartons = 0;
    let totalCartonsType2 = 0;
    let totalCartonsType3 = 0;
    let totalBottles = 0;
    let totalActualUnits = 0;
    let totalTargetUnits = 0;
    // SQC / QC HOLD / NUM day totals — a plain sum of the hourly values (not
    // an average). Blank, null or non-numeric values count as zero; a real 0
    // still contributes. Each displayed hourly row is counted exactly once.
    const sumNumericField = (field: 'sqc' | 'qc_hold' | 'num'): number => {
      let total = 0;
      for (const k of displayKeys) {
        const raw = activeRows[k]?.[field];
        if (raw == null) continue;
        const v = parseFloat(String(raw));
        if (!isNaN(v)) total += v;
      }
      return total;
    };
    const gobCount = gobCountFor(activeMachine);
    for (const k of displayKeys) {
      const e = activeRows[k];
      const ct = parseInt(e?.cartons ?? '');
      if (!isNaN(ct)) totalCartons += ct;
      const ct2 = parseInt(e?.cartons_2 ?? '');
      if (!isNaN(ct2)) totalCartonsType2 += ct2;
      const ct3 = parseInt(e?.cartons_3 ?? '');
      if (!isNaN(ct3)) totalCartonsType3 += ct3;
      const pieces = calcTotalBottlesInNos(e);
      if (pieces !== null) totalBottles += pieces;
      // Day Avg / Summary is total actual production units ÷ total
      // As-Per-Speed target units, using the same PRODUCTION TIME duration as
      // the Machine Wise report (Lehr Out adjusted), not the row's raw
      // Packing/Layer-Out duration. A row contributes only when both its actual
      // count and its speed/duration-based target are valid; a real zero
      // actual still contributes 0 to the numerator.
      const durationHours = productionTimeSlots[k]?.durationMinutes
        ? productionTimeSlots[k].durationMinutes / 60
        : durationByKey[k] ?? 1;
      const speed = parseFloat(e?.speed_per_min ?? '');
      const theoretical = Number.isFinite(speed) && speed > 0 && Number.isFinite(durationHours) && durationHours > 0
        ? calculateTheoreticalBottles(speed, gobCount, durationHours)
        : 0;
      if (Number.isFinite(theoretical) && theoretical > 0 && pieces !== null && Number.isFinite(pieces)) {
        totalActualUnits += pieces;
        totalTargetUnits += theoretical;
      }
    }
    return {
      totalCartons,
      totalCartonsType2,
      totalCartonsType3,
      totalBottles,
      avgEff: totalTargetUnits > 0 ? ((totalActualUnits / totalTargetUnits) * 100).toFixed(1) : '—',
      totalSqc: sumNumericField('sqc'),
      totalQcHold: sumNumericField('qc_hold'),
      totalNum: sumNumericField('num'),
    };
  }, [activeRows, activeMachine, displayKeys, durationByKey, productionTimeSlots, gobCountFor]);

  // ── Save / Export / Print ────────────────────────────────────────────────
  /**
   * Slots the POST response does not prove were stored. The save endpoint
   * re-queries the day it just committed and returns it, so a row we sent with a
   * bottle that is missing (or comes back with a different bottle) means that
   * row never reached the database — the save must be reported as a failure
   * instead of showing a success message for data that will vanish on refresh.
   */
  const unconfirmedBottleRows = (
    sent: Record<string, Record<string, QualityHourlyEntry>>,
    saved: QualityDayHourly | undefined
  ): string[] => {
    const missing: string[] = [];
    if (!saved) return missing;
    for (const [mStr, timeMap] of Object.entries(sent)) {
      for (const [time, entry] of Object.entries(timeMap)) {
        if (!entry?.bottle_id) continue;
        const stored = saved[mStr]?.[time];
        if (!stored || String(stored.bottle_id) !== String(entry.bottle_id)) {
          missing.push(`Machine ${mStr} · ${time}`);
        }
      }
    }
    return missing;
  };

  // Builds the smallest correct payload: only rows edited in this session and
  // rows that carry real data are included — never the pre-loaded empty 24-slot
  // grid. Touched-but-cleared rows are still sent so the backend clears values
  // that were previously saved. Split rows are always sent (even when blank)
  // so their structure persists after Save/Refresh/reload; deleting a split is
  // persisted by omitting it (the backend drops orphaned splits). Only the
  // row-checkbox save calls this (single-row payloads).
  const buildSavePayload = (
    date: string,
    store: Record<string, Record<string, Record<string, QualityHourlyEntry>>>,
    touched: Record<string, Record<string, number>> | undefined,
    touchedOnly = false
  ): Record<string, Record<string, QualityHourlyEntry>> => {
    const out: Record<string, Record<string, QualityHourlyEntry>> = {};
    const byMachine = store[date] ?? {};
    for (const [mStr, timeMap] of Object.entries(byMachine)) {
      const mNum = parseInt(mStr, 10) || activeMachine;
      // Duration per row for this machine, derived from the SAME layer-out
      // adjusted timeline the table displays (hourly = 1 normally, fractional
      // at a layer-out boundary, split segments = their real span).
      const { orderedKeys: ordered, slots: timeline } =
        buildLayerOutTimelineForDateMachine(date, mStr, store, layerOutInputsRef.current);
      const shiftMap: Record<string, number> = {};
      const hourlyShift = new Map<string, number>(PRODUCTION_TIMES.map((pt) => [pt.time, pt.shift_id - 1]));
      for (const k of ordered) {
        if (hourlyShift.has(k)) {
          shiftMap[k] = hourlyShift.get(k) ?? 0;
        } else {
          const tOwn = toTimelineMinutes(k);
          let s = 0;
          for (const pt of PRODUCTION_TIMES) {
            const tPt = toTimelineMinutes(pt.time);
            if (tPt !== null && tOwn !== null && tPt <= tOwn) s = pt.shift_id - 1;
            else break;
          }
          const storedShift = timeMap[k]?.shift_id;
          shiftMap[k] = storedShift ? Math.max(0, Math.min(2, storedShift - 1)) : s;
        }
      }
      const prodTimeline = buildProductionTimeline(
        ordered,
        timeline,
        shiftMap,
        layerOutValuesForDateMachine(layerOutInputsRef.current, date, mStr),
      );
      // Split-group inheritance: the hourly row immediately following a split
      // is that split's second segment, so it carries the split's group when
      // it has none of its own (e.g. it was created after the split). The
      // group is grouping/history only — durations, quantities, jobs and
      // efficiency are untouched.
      const inheritedGroup: Record<string, string> = {};
      for (let i = 0; i < ordered.length; i++) {
        const key = ordered[i];
        const group = (timeMap[key]?.split_group_id ?? '').trim();
        if (group && isSplitKey(key) && i + 1 < ordered.length) {
          const follower = ordered[i + 1];
          // Never inherit onto a locked row: that would put a group the stored
          // row does not have into its payload, which the backend correctly
          // answers with "This row is locked and cannot be edited."
          if (!(timeMap[follower]?.split_group_id ?? '').trim()
            && !timeMap[follower]?.is_locked
            && !inheritedGroup[follower]) {
            inheritedGroup[follower] = group;
          }
        }
      }
      for (const [time, entry] of Object.entries(timeMap)) {
        if (!entry) continue;
        const isSplit = isSplitKey(time);
        const isTouched = !!touched?.[mStr]?.[time];
        if (touchedOnly && !isTouched && !isSplit) continue;
        const meaningful = hasMonitorData(entry);
        if (!isSplit) {
          if (!isTouched && !meaningful) continue;
          // A blank row the component invented (no entry_id from the database)
          // carries nothing to write: sending it would be a pointless no-op at
          // best and could blank out a stored row for the same slot at worst.
          // Deliberately cleared rows always carry their entry_id and are kept.
          if (!meaningful && !entry.entry_id) continue;
        } else if (touchedOnly && !isTouched && !meaningful && !entry.entry_id) {
          continue;
        }
        // Actual period from the adjusted timeline (falls back to ordering when
        // a key cannot be parsed).
        const idx = ordered.indexOf(time);
        const slot = timeline[time];
        const prodSlot = prodTimeline[time];
        const periodStart = slot?.start ?? (idx > 0 ? ordered[idx - 1] : time);
        const periodEnd = slot?.end ?? time;
        const durationHours = slot
          ? slot.durationMinutes / 60
          : durationHoursFromEntry(entry, getDurationHoursForKey(ordered, time));
        (out[mStr] ??= {})[time] = {
          ...entry,
          report_id: date,
          weight_avg: calcRowAvgFor(entry, mNum),
          bottles_in_nos: calcBottlesInNosFor(entry),
          efficiency_percentage: calcEffFor(entry, mNum, durationHours),
          period_start: periodStart,
          period_end: periodEnd,
          split_group_id: (entry.split_group_id ?? '').trim() || inheritedGroup[time] || '',
        } as QualityHourlyEntry;
      }
    }
    return out;
  };

  /**
   * Legacy full-day write path, retained but no longer reachable from the UI
   * (the Save button was removed). Row-checkbox saves use single-row
   * qualityRepository.save calls in toggleRowLock instead — no edit, extend,
   * refresh or lifecycle hook calls this automatically.
   */
  const runSave = async (dates: string[]): Promise<void> => {
    if (!canEdit) {
      toast.error('You do not have permission to edit quality data.');
      return;
    }
    // Guard against concurrent/duplicate submissions.
    if (savingRef.current) return;
    savingRef.current = true;
    // Show "Saving..." immediately so the status paints even when the request
    // takes a while. React flushes these updates before the awaited request
    // below yields back.
    setSaving(true);
    setSaveStatus('saving');
    setSaveError('');
    let failed = 0;

    try {
      // The selected date plus every date that received a continuation row via
      // "+". Continuations live under their OWN date keys and are saved with
      // those dates, so saving today never drops tomorrow's 9 AM row.
      const datesToSave = new Set<string>(dates);
      for (const auxKey of Object.keys(continuationDates.current)) datesToSave.add(auxKey);

      let attempted = false;
      let savedAny = false;
      let lastError = '';
      for (const date of datesToSave) {
        // Re-read the refs on every iteration: a save response merges the
        // database ids back into the store, and a later date in this loop must
        // build its payload from that merged state.
        const store = productionStoreRef.current;
        const payload = buildSavePayload(date, store, touchedTimes.current[date], false);
        // Manual save persists the full day state including shift assignments.
        const shifts = shiftStoreRef.current[date] ?? {};
        const deletedForDate: Record<string, string[]> = {};
        for (const [mStr, set] of Object.entries(deletedSplitsRef.current[date] ?? {})) {
          if (set.size > 0) deletedForDate[mStr] = [...set];
        }
        const hasDeleted = Object.keys(deletedForDate).length > 0;
        if (Object.keys(store[date] ?? {}).length === 0 && Object.keys(shifts).length === 0 && !hasDeleted) continue;
        if (Object.keys(payload).length === 0 && Object.keys(shifts).length === 0 && !hasDeleted) continue;
        // Remember which sequence numbers this request is about to persist so
        // only those marks can be cleared when it comes back.
        const sentSeqs: Record<string, Record<string, number>> = {};
        const touchedNow = touchedTimes.current[date];
        for (const [mStr, timeMap] of Object.entries(payload)) {
          for (const time of Object.keys(timeMap)) {
            const seq = touchedNow?.[mStr]?.[time];
            if (seq) (sentSeqs[mStr] ??= {})[time] = seq;
          }
        }
        const result = await qualityRepository.save(date, payload, shifts, {
          deletedSplits: deletedForDate,
          clientId: qualityClientId,
        });
        attempted = true;
        if (!result.ok) {
          // Never swallow the reason: the rows for this date were NOT saved.
          failed += 1;
          if (result.error) lastError = result.error;
          continue;
        }
        // The response is the committed database state for this day. Only call
        // the day "saved" once every bottle row we sent is provably in it —
        // otherwise the data would silently disappear on the next refresh.
        const unconfirmed = unconfirmedBottleRows(payload, result.hourly);
        if (unconfirmed.length > 0) {
          failed += 1;
          lastError =
            `the server did not store ${unconfirmed.length} row(s): ` +
            unconfirmed.slice(0, 5).join(', ');
          continue;
        }
        savedAny = true;

        if (result.continuation && result.continuationDate && Object.keys(result.continuation).length > 0) {
          const nextDateKey = result.continuationDate;
          const contData = result.continuation;
          setProductionStore((prev) => {
            const prevDate = prev[nextDateKey] ?? {};
            const machineKeys = new Set<string>([...Object.keys(contData), ...Object.keys(prevDate)]);
            const mergedDate: Record<string, Record<string, QualityHourlyEntry>> = {};
            for (const mKey of machineKeys) {
              const contMachine = contData[mKey] ?? {};
              const prevMachine = prevDate[mKey] ?? {};
              const byTime: Record<string, QualityHourlyEntry> = {};
              for (const tKey of new Set<string>([...Object.keys(contMachine), ...Object.keys(prevMachine)])) {
                const contEntry = contMachine[tKey];
                const prevEntry = prevMachine[tKey];
                if (!contEntry) {
                  byTime[tKey] = prevEntry;
                } else if (!prevEntry) {
                  byTime[tKey] = contEntry;
                } else {
                  const merged: QualityHourlyEntry = {
                    ...prevEntry,
                    entry_id: contEntry.entry_id || prevEntry.entry_id || '',
                    report_id: contEntry.report_id || prevEntry.report_id || '',
                    job_id: contEntry.job_id || prevEntry.job_id || '',
                    bottle_id: prevEntry.bottle_id || contEntry.bottle_id || '',
                  };
                  byTime[tKey] = MERGED_ROW_FIELDS.every((f) => merged[f] === prevEntry[f])
                    ? prevEntry
                    : merged;
                }
              }
              mergedDate[mKey] = stampSplitPeriods(byTime);
            }
            return { ...prev, [nextDateKey]: mergedDate };
          });
          continuationDates.current[nextDateKey] = true;
        }

        // The database owns entry_id and job_id: write the DB-generated ids
        // returned by the save back into the live store so display and
        // subsequent saves reuse the same ids instead of creating new ones.
        if (result.hourly && Object.keys(result.hourly).length > 0) {
          const saved = result.hourly;
          setProductionStore((prev) => {
            const prevDate = prev[date] ?? {};
            const machineKeys = new Set<string>([...Object.keys(saved), ...Object.keys(prevDate)]);
            const mergedDate: Record<string, Record<string, QualityHourlyEntry>> = {};
            for (const mKey of machineKeys) {
              const savedMachine = saved[mKey] ?? {};
              const prevMachine = prevDate[mKey] ?? {};
              const byTime: Record<string, QualityHourlyEntry> = {};
              for (const tKey of new Set<string>([...Object.keys(savedMachine), ...Object.keys(prevMachine)])) {
                const savedEntry = savedMachine[tKey];
                const prevEntry = prevMachine[tKey];
                if (!savedEntry) {
                  byTime[tKey] = prevEntry;
                } else if (!prevEntry) {
                  byTime[tKey] = savedEntry;
                } else {
                  // Keep the operator's current values; the id fields
                  // (entry_id, report_id, job_id) come from the authoritative
                  // database response. bottle_id is only ever
                  // *adopted* from the response when the local row is empty, so
                  // a saved selection can never be blanked by a stale or empty
                  // response while an empty row can still pick up what the
                  // database actually stored.
                  const merged: QualityHourlyEntry = {
                    ...prevEntry,
                    entry_id: savedEntry.entry_id || prevEntry.entry_id || '',
                    report_id: savedEntry.report_id || prevEntry.report_id || '',
                    job_id: savedEntry.job_id || prevEntry.job_id || '',
                    bottle_id: prevEntry.bottle_id || savedEntry.bottle_id || '',
                    split_group_id: savedEntry.split_group_id || prevEntry.split_group_id || '',
                  };
                  // The response carries the whole 4 x 24 grid, but only the
                  // rows the operator actually changed can differ. Reusing the
                  // previous object when none of the five merged fields moved
                  // keeps every untouched row referentially stable, so the
                  // memoized <QualityTimeRow> components skip re-rendering.
                  byTime[tKey] = MERGED_ROW_FIELDS.every((f) => merged[f] === prevEntry[f])
                    ? prevEntry
                    : merged;
                }
              }
              mergedDate[mKey] = stampSplitPeriods(byTime);
            }
            return { ...prev, [date]: mergedDate };
          });
        }
        // These rows are now persisted. Clear ONLY the marks this request
        // carried: a cell edited again while the request was in flight has a
        // newer sequence number, so it stays marked and is included in the next
        // manual save. Clearing the whole date instead would silently drop
        // that edit when the page is refreshed.
        const byDateTouched = touchedTimes.current[date];
        if (byDateTouched) {
          for (const [mStr, byTime] of Object.entries(sentSeqs)) {
            const live = byDateTouched[mStr];
            if (!live) continue;
            for (const [tKey, seq] of Object.entries(byTime)) {
              if (live[tKey] === seq) delete live[tKey];
            }
          }
        }
        // Split deletions confirmed by the backend no longer need to be sent.
        if (deletedSplitsRef.current[date]) delete deletedSplitsRef.current[date];
        setSavedFlags((prev) => ({ ...prev, [date]: true }));
      }

      if (failed > 0) {
        const message = lastError
          ? `Save failed — ${lastError}`
          : 'Save failed — changes were not persisted. Check your connection and try again.';
        setSaveError(message);
        setSaveStatus('error');
        toast.error(message);
      } else if (savedAny) {
        setSaveError('');
        setSaveStatus('saved');
        toast.success(`Saved production quality data for ${dateLabel}`);
      } else if (attempted) {
        setSaveStatus('error');
        toast.error('Save failed — changes were not persisted. Check your connection and try again.');
      } else {
        // Nothing was left to write — the grid holds no meaningful rows.
        setSaveError('');
        setSaveStatus('idle');
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    // No automatic retry and no status auto-reset (legacy full-day path).
  };

  // Snapshot of every machine's rows for the selected date. The date load
  // already returns the full 24 x 4 grid, so the store normally holds all four
  // machines. If Export/Print runs before that load finishes (or the load
  // failed and no rows are cached), fetch the same day once so a machine is
  // never reported empty by accident.
  const reportStoreForDate = useCallback(async (): Promise<QualityHourlyStore> => {
    if (productionStore[dateKey]) return productionStore;
    const { hourly, ok } = await qualityRepository.load(dateKey);
    if (!ok) return productionStore;
    return { ...productionStore, [dateKey]: hourly };
  }, [dateKey, productionStore]);

  const buildReportsForAllMachines = useCallback(
    (store: QualityHourlyStore) =>
      [1, 2, 3, 4].map((machineNo) =>
        buildMachineReportModel(machineNo, dateKey, store, layerOutInputs, gobCountFor(machineNo)),
      ),
    [dateKey, layerOutInputs, gobCountFor],
  );

  // Excel export — ONE workbook with FOUR worksheets (Machine 1 … Machine 4),
  // in machine order. Each sheet holds only its own machine's report with the
  // existing centered heading, table layout, shift colours and Day Avg /
  // Summary row. Layout, borders, colours and column order mirror the PDF
  // report. Every row comes from the selected date's loaded store for that
  // machine, so records are never combined across machines and no calculation
  // changes.
  const handleExport = async () => {
    try {
      // exceljs is only needed for export — load it lazily so the initial
      // bundle stays small (same pattern as the planning module export).
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;

      const store = await reportStoreForDate();
      const reports = buildReportsForAllMachines(store);
      const bottleNameFor = (id: string) => bottleNameById.get(id) ?? id;

      // Report heading — company name + selected date and day + machine.
      const [day, month, year] = dateLabel.split('-');
      const reportDate = new Date(`${year}-${month}-${day}T00:00:00`);
      const dateAndDay = `${dateLabel} - ${reportDate.toLocaleDateString('en-US', {
        weekday: 'long',
      })}`;

      // Keep real numbers as numbers so Excel can format/sort them, while
      // descriptive text (names, times, pack types, remarks) stays untouched.
      const numeric = (value: unknown): any => {
        if (typeof value === 'number') return Number.isFinite(value) ? value : '';
        if (typeof value !== 'string') return value ?? '';
        const trimmed = value.trim();
        if (!trimmed) return '';
        if (/^-?(?:\d+|\d*\.\d+)$/.test(trimmed)) return Number(trimmed);
        return value;
      };

      // ARGB colours, kept in sync with the PDF's SHIFT_ROW_BG palette.
      const toArgb = (hex: string) => `FF${hex.replace('#', '').toUpperCase()}`;
      const HEADER_FILL = 'FF1E293B'; // dark navy, same as PDF headStyles
      const SUMMARY_FILL = 'FFF0F4FA';
      const SPLIT_FILL = toArgb('#fff7e1');
      const BORDER_COLOR = 'FFCBD5E1';

      const workbook = new ExcelJS.Workbook();

      // One shared set of widths for every machine worksheet. Machines 2/3
      // omit Weight M while machines 1/4 include it; widths stay readable in
      // both layouts. When third packing is shown, the three TYPE 3 columns are
      // appended after the TYPE 2 Cartons column.
      const colWidths = showThirdPacking
        ? [6.5, 9.5, 9.5, 24, 6.5, 7.5, 7.5, 8, 8.5, 9, 10, 9.5, 8.5, 10, 9.5, 8.5, 10, 9.5, 8.5, 6.5, 8.5, 14, 20]
        : [6.5, 9.5, 9.5, 24, 6.5, 7.5, 7.5, 8, 8.5, 9, 10, 9.5, 8.5, 10, 9.5, 8.5, 8.5, 14, 20];

      const tableHeaderFor = (hasM: boolean) => [
        'Shift',
        'Time',
        'Production Timeline',
        'Bottle Name',
        'without name',
        ...(hasM ? ['Weight F', 'Weight M', 'Weight R'] : ['Weight F', 'Weight R']),
        'Average',
        'Speed/Min',
        'Pack Type',
        'Pack Size',
        'Cartons',
        'Pack Type',
        'Pack Size',
        'Cartons',
        ...(showThirdPacking ? ['Pack Type', 'Pack Size', 'Cartons', 'Sample'] : []),
        'Bottles',
        'Pieces EFF%',
        'Remarks',
      ];

      // Each machine goes to its own worksheet in sequence. No machine's rows
      // are ever written to another machine's sheet.
      for (const report of reports) {
        const worksheet = workbook.addWorksheet(`Machine ${report.machineNo}`);

        colWidths.forEach((width, index) => {
          worksheet.getColumn(index + 1).width = width;
        });

        // Hide Excel's default gridlines on every machine sheet.
        worksheet.views = [{ showGridLines: false }];

        const tableHeader = tableHeaderFor(report.hasM);
        const colCount = tableHeader.length;

        let rowNumber = 1;

        // ── Centered machine heading (merged across this report's width) ──
        worksheet.getRow(rowNumber).getCell(1).value = reportHeader.company;
        worksheet.mergeCells(rowNumber, 1, rowNumber, colCount);
        const titleRow = worksheet.getRow(rowNumber);
        titleRow.height = 26;
        titleRow.getCell(1).font = { bold: true, size: 14, color: { argb: 'FF1E293B' } };
        titleRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        rowNumber++;

        worksheet.getRow(rowNumber).getCell(1).value =
          `${dateAndDay}    Machine: No. ${report.machineNo}`;
        worksheet.mergeCells(rowNumber, 1, rowNumber, colCount);
        const subtitleRow = worksheet.getRow(rowNumber);
        subtitleRow.height = 20;
        subtitleRow.getCell(1).font = { bold: true, size: 10.5, color: { argb: 'FF1E293B' } };
        subtitleRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        rowNumber++;

        // ── Column header row: dark navy + white bold, wrapped labels ─────
        const headerRow = worksheet.getRow(rowNumber);
        headerRow.values = tableHeader;
        headerRow.height = 34;
        for (let c = 1; c <= colCount; c++) {
          const cell = headerRow.getCell(c);
          cell.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          cell.border = {
            top: { style: 'thin', color: { argb: BORDER_COLOR } },
            left: { style: 'thin', color: { argb: BORDER_COLOR } },
            bottom: { style: 'thin', color: { argb: BORDER_COLOR } },
            right: { style: 'thin', color: { argb: BORDER_COLOR } },
          };
        }
        rowNumber++;

        // ── Body: this machine's displayed rows only (24 hourly rows plus
        // its split segments), in timeline order. ───────────────────────────
        const bodyStartRow = rowNumber;
        const bodyMeta: { shiftIdx: number; grouped: boolean }[] = [];
        for (const key of report.displayKeys) {
          const e = report.rows[key];
          const slot = report.timelineSlots[key];
          const timeLabel = slot
            ? formatIntervalDisplayLabel(slot.start, slot.end)
            : getIntervalDisplayForKey(report.displayKeys, key, e);
          const productionSlot = report.productionTimeSlots[key];
          const productionTimeLabel = productionSlot
            ? formatProductionIntervalLabel(productionSlot.start, productionSlot.end)
            : timeLabel;
          const shiftIdx = e?.shift_id
            ? Math.max(0, Math.min(2, e.shift_id - 1))
            : (report.shiftIdxByKey[key] ?? 0);
          bodyMeta.push({
            shiftIdx,
            grouped: !!(e?.split_group_id ?? '').trim(),
          });

          worksheet.getRow(rowNumber).values = [
            SHIFT_LABELS[shiftIdx] ?? '',
            timeLabel,
            productionTimeLabel,
            e?.bottle_id ? bottleNameFor(e.bottle_id) : '',
            (e?.without_name ?? e?.no_name_export) ? 'Yes' : '',
            numeric(e?.weight_front ?? ''),
            ...(report.hasM ? [numeric(e?.weight_middle ?? '')] : []),
            numeric(e?.weight_rear ?? ''),
            numeric(calcRowAverage(e, report.gobCount)),
            numeric(e?.speed_per_min ?? ''),
            (e?.packing_category ?? []).join(' / '),
            numeric(e?.packing_size ?? ''),
            numeric(e?.cartons ?? ''),
            (e?.packing_category_2 ?? []).join(' / '),
            numeric(e?.packing_size_2 ?? ''),
            numeric(e?.cartons_2 ?? ''),
            ...(showThirdPacking ? [
              (e?.packing_category_3 ?? []).join(' / '),
              numeric(e?.packing_size_3 ?? ''),
              numeric(e?.cartons_3 ?? ''),
              e?.sample ? 'Yes' : '',
            ] : []),
            numeric(calcBottlesInNos(e) || e?.bottles_in_nos || ''),
            numeric(calcEffForEntry(
              e,
              report.gobCount,
              slot ? slot.durationMinutes / 60 : report.durationByKey[key] ?? 1,
            )),
            e?.remarks ?? '',
          ];
          rowNumber++;
        }

        // ── Day Avg / Summary row — this machine's own totals ─────────────
        const summaryValues: any[] = new Array(colCount).fill('');
        summaryValues[0] = 'Day Avg / Summary';
        let wIdx = 4;
        wIdx++; // without name (kept blank in summary)
        summaryValues[wIdx++] = numeric(report.dayAvgs.front);
        if (report.hasM) summaryValues[wIdx++] = numeric(report.dayAvgs.middle);
        summaryValues[wIdx++] = numeric(report.dayAvgs.rear);
        summaryValues[wIdx++] = numeric(report.dayAvgs.avg);
        wIdx++; // Speed
        wIdx++; // TYPE 1 Pack Type
        wIdx++; // TYPE 1 Pack Size
        summaryValues[wIdx++] = report.stats.totalCartons;
        wIdx++; // TYPE 2 Pack Type
        wIdx++; // TYPE 2 Pack Size
        summaryValues[wIdx++] = report.stats.totalCartonsType2;
        if (showThirdPacking) {
          wIdx++; // TYPE 3 Pack Type
          wIdx++; // TYPE 3 Pack Size
          summaryValues[wIdx++] = report.stats.totalCartonsType3;
          wIdx++; // Sample (kept blank in summary)
        }
        summaryValues[wIdx++] = report.stats.totalBottles;
        summaryValues[wIdx++] = `${report.stats.avgEff}%`;
        const summaryRowNumber = rowNumber;
        worksheet.getRow(summaryRowNumber).values = summaryValues;
        worksheet.mergeCells(summaryRowNumber, 1, summaryRowNumber, 4);

        // ── Body + summary formatting ──────────────────────────────────────
        for (let r = bodyStartRow; r <= summaryRowNumber; r++) {
          const row = worksheet.getRow(r);
          const isSummary = r === summaryRowNumber;
          const meta = bodyMeta[r - bodyStartRow];
          const fill = isSummary
            ? SUMMARY_FILL
            : meta?.grouped
              ? SPLIT_FILL
              : toArgb(SHIFT_ROW_BG[meta?.shiftIdx ?? 0] ?? SHIFT_ROW_BG[0]);

          row.height = isSummary ? 20 : 18;

          for (let c = 1; c <= colCount; c++) {
            const cell = row.getCell(c);
            // Bottle Name (col 4), without name (col 5) and Remarks (last) stay left aligned;
            // every numeric/time column is centered like the PDF.
            const leftAligned = c === 4 || c === 5 || c === colCount;
            const horizontal = isSummary && c === 1 ? 'right' : leftAligned ? 'left' : 'center';

            cell.font = { bold: isSummary, size: 9, color: { argb: 'FF1E293B' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
            cell.alignment = { horizontal, vertical: 'middle', wrapText: leftAligned };
            cell.border = {
              top: { style: 'thin', color: { argb: BORDER_COLOR } },
              left: { style: 'thin', color: { argb: BORDER_COLOR } },
              bottom: { style: 'thin', color: { argb: BORDER_COLOR } },
              right: { style: 'thin', color: { argb: BORDER_COLOR } },
            };
          }
        }

        // ── Print setup per machine sheet: landscape, one page wide, footer
        // title/paging. Each sheet describes its own machine only. ──────────
        worksheet.pageSetup = {
          paperSize: 9, // A4
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          horizontalCentered: true,
          margins: {
            left: 0.25,
            right: 0.25,
            top: 0.5,
            bottom: 0.6,
            header: 0.2,
            footer: 0.25,
          },
        };

        const footerText =
          `&L&"Calibri,Regular"&8Hourly Production Monitor — Machine ${report.machineNo} — ${dateLabel}` +
          '&R&"Calibri,Regular"&8Page &P of &N';
        worksheet.headerFooter.oddFooter = footerText;
        worksheet.headerFooter.evenFooter = footerText;
      }

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `production-quality-monitor-all-machines-${dateKey}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported all 4 machines — ${dateLabel} to Excel`);
    } catch (error) {
      console.error(error);
      toast.error('Failed to export Excel. Please try again.');
    }
  };

  // Report-specific Excel export (SQC/QC HOLD or Numbering), driven by the
  // top-right selector. Styling follows the same exceljs pattern as the
  // production export: centred company heading, date/report subtitle, navy
  // header row, thin borders, one worksheet per machine, A4 landscape.
  const handleExportReport = async () => {
    const data = reportDataRef.current;
    if (!data || data.layout !== selectedReportType) {
      toast.error('Report data is still loading. Please try again in a moment.');
      return;
    }
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;

      const isSqc = selectedReportType === 'sqc';
      const reportName = isSqc ? 'SQC/QC HOLD Report' : 'Numbering Report';
      const fileName = isSqc
        ? `SQC_QC_HOLD_Report_${dateKey}.xlsx`
        : `Numbering_Report_${dateKey}.xlsx`;
      const columns = data.columns;
      const colCount = columns.length;

      // Keep real numbers as numbers so Excel can format/sort them; text stays
      // untouched (same approach as handleExport).
      const numeric = (value: string): any => {
        const text = (value ?? '').trim();
        if (!text) return '';
        if (/^-?(?:\d+|\d*\.\d+)$/.test(text)) return Number(text);
        return value;
      };
      const toArgb = (hex: string) => `FF${hex.replace('#', '').toUpperCase()}`;
      const HEADER_FILL = 'FF1E293B';
      const BORDER_COLOR = 'FFCBD5E1';
      const ALT_FILL = toArgb('#f8fafc');
      const widths = isSqc
        ? [24, 8, 12, 13, 13, 10, 10, 12, 30, 10, 10, 16, 20]
        : [24, 13, 8, 12, 10, 10, 30, 10, 10, 16, 20];

      const workbook = new ExcelJS.Workbook();
      for (const machine of data.machines) {
        const worksheet = workbook.addWorksheet(`Machine ${machine.machineNo}`);
        worksheet.views = [{ showGridLines: false }];
        widths.forEach((width, i) => {
          worksheet.getColumn(i + 1).width = width;
        });

        let rowNumber = 1;
        worksheet.getRow(rowNumber).getCell(1).value = reportHeader.company;
        worksheet.mergeCells(rowNumber, 1, rowNumber, colCount);
        const titleRow = worksheet.getRow(rowNumber);
        titleRow.height = 26;
        titleRow.getCell(1).font = { bold: true, size: 14, color: { argb: 'FF1E293B' } };
        titleRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        rowNumber++;

        worksheet.getRow(rowNumber).getCell(1).value = `Date: ${dateLabel} — ${reportName}`;
        worksheet.mergeCells(rowNumber, 1, rowNumber, colCount);
        const subtitleRow = worksheet.getRow(rowNumber);
        subtitleRow.height = 20;
        subtitleRow.getCell(1).font = { bold: true, size: 10.5, color: { argb: 'FF1E293B' } };
        subtitleRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        rowNumber++;

        const headerRow = worksheet.getRow(rowNumber);
        headerRow.values = columns;
        headerRow.height = 32;
        for (let c = 1; c <= colCount; c++) {
          const cell = headerRow.getCell(c);
          cell.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          cell.border = {
            top: { style: 'thin', color: { argb: BORDER_COLOR } },
            left: { style: 'thin', color: { argb: BORDER_COLOR } },
            bottom: { style: 'thin', color: { argb: BORDER_COLOR } },
            right: { style: 'thin', color: { argb: BORDER_COLOR } },
          };
        }
        rowNumber++;

        for (const row of machine.rows) {
          const excelRow = worksheet.getRow(rowNumber);
          excelRow.height = 18;
          const fill = rowNumber % 2 === 0 ? ALT_FILL : 'FFFFFFFF';
          for (let c = 1; c <= colCount; c++) {
            const cell = excelRow.getCell(c);
            cell.value = numeric(row[c - 1] ?? '');
            cell.font = { size: 9, color: { argb: 'FF1E293B' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
            cell.alignment = {
              horizontal: c === 1 || c === colCount ? 'left' : 'center',
              vertical: 'middle',
              wrapText: true,
            };
            cell.border = {
              top: { style: 'thin', color: { argb: BORDER_COLOR } },
              left: { style: 'thin', color: { argb: BORDER_COLOR } },
              bottom: { style: 'thin', color: { argb: BORDER_COLOR } },
              right: { style: 'thin', color: { argb: BORDER_COLOR } },
            };
          }
          rowNumber++;
        }

        worksheet.pageSetup = {
          paperSize: 9, // A4
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          horizontalCentered: true,
          margins: {
            left: 0.25,
            right: 0.25,
            top: 0.5,
            bottom: 0.6,
            header: 0.2,
            footer: 0.25,
          },
        };
        const footerText =
          `&L&"Calibri,Regular"&8${reportName} — Machine ${machine.machineNo} — ${dateLabel}` +
          '&R&"Calibri,Regular"&8Page &P of &N';
        worksheet.headerFooter.oddFooter = footerText;
        worksheet.headerFooter.evenFooter = footerText;
      }

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${reportName} — ${dateLabel} to Excel`);
    } catch (error) {
      console.error(error);
      toast.error('Failed to export the report to Excel. Please try again.');
    }
  };

  // Report Print: mark the print as report-scoped, then let @media print show
  // only the selected RePackingReport. The browser dialog also offers PDF.
  const handlePrintReport = () => setPrintScope('report');

  // Speed & Weight / Monthly Draw: open the native print dialog for the active
  // view; @media print hides every other tab and uses the matching header.
  const handlePrintOther = () => setPrintScope('other');

  useEffect(() => {
    if (!printScope) return;
    // Wait for the print-scope class to reach the DOM before opening the dialog.
    const timer = window.setTimeout(() => window.print(), 0);
    const clear = () => setPrintScope(null);
    window.addEventListener('afterprint', clear);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterprint', clear);
    };
  }, [printScope]);

  const [isPrinting, setIsPrinting] = useState(false);

  // Generates ONE landscape PDF containing all four machine reports — one
  // complete machine per page with an explicit page break between reports.
  // The existing PDF design/formatting is unchanged; only the scope moves from
  // the selected machine to all four machines of the selected date.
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

      // All four machines come from the same loaded day store the table uses
      // (fetched once if the date has not finished loading). Each machine
      // reads only its own rows.
      const store = await reportStoreForDate();
      const reports = buildReportsForAllMachines(store);

      const bottleNameFor = (id: string) => bottleNameById.get(id) ?? id;

      // Report header — company name + selected date and day, centred.
      const [day, month, year] = dateLabel.split('-');
      const reportDate = new Date(`${year}-${month}-${day}T00:00:00`);
      const dateAndDay = `${dateLabel} - ${reportDate.toLocaleDateString('en-US', {
        weekday: 'long',
      })}`;

      const PAGE_MARGIN_X = 7.5;
      const PAGE_MARGIN_BOTTOM = 8;
      const TABLE_START_Y = 17;
      const FOOTER_Y_FROM_BOTTOM = 4.5;

      // ── One PDF section per machine, using that machine's own rows, gob
      // layout and summary values. Nothing is combined across machines. ───
      const sections = reports.map((report) => {
        const head = [[
          'Shift',
          'Time',
          'Production Timeline',
          'Bottle Name',
          'without name',
          ...(report.hasM ? ['Weight F', 'Weight M', 'Weight R'] : ['Weight F', 'Weight R']),
          'Average',
          'Speed/Min',
          'Pack Type',
          'Pack Size',
          'Cartons',
          'Pack Type',
          'Pack Size',
          'Cartons',
          ...(showThirdPacking ? ['Pack Type', 'Pack Size', 'Cartons', 'Sample'] : []),
          'Bottles',
          'Pieces EFF%',
          'Remarks',
        ]];

        const body: any[][] = [];
        const bodyMeta: { shiftIdx: number; grouped: boolean; summary?: boolean }[] = [];
        for (const key of report.displayKeys) {
          const e = report.rows[key];
          const slot = report.timelineSlots[key];
          const timeLabel = slot
            ? formatIntervalDisplayLabel(slot.start, slot.end)
            : getIntervalDisplayForKey(report.displayKeys, key, e);
          const productionSlot = report.productionTimeSlots[key];
          const productionTimeLabel = productionSlot
            ? formatProductionIntervalLabel(productionSlot.start, productionSlot.end)
            : timeLabel;
          const shiftIdx = e?.shift_id
            ? Math.max(0, Math.min(2, e.shift_id - 1))
            : (report.shiftIdxByKey[key] ?? 0);
          bodyMeta.push({ shiftIdx, grouped: !!(e?.split_group_id ?? '').trim() });
          body.push([
            SHIFT_LABELS[shiftIdx] ?? '',
            timeLabel,
            productionTimeLabel,
            e?.bottle_id ? bottleNameFor(e.bottle_id) : '',
            (e?.without_name ?? e?.no_name_export) ? 'Yes' : '',
            e?.weight_front ?? '',
            ...(report.hasM ? [e?.weight_middle ?? ''] : []),
            e?.weight_rear ?? '',
            calcRowAverage(e, report.gobCount),
            e?.speed_per_min ?? '',
            (e?.packing_category ?? []).join(' / '),
            e?.packing_size ?? '',
            e?.cartons ?? '',
            (e?.packing_category_2 ?? []).join(' / '),
            e?.packing_size_2 ?? '',
            e?.cartons_2 ?? '',
            ...(showThirdPacking ? [
              (e?.packing_category_3 ?? []).join(' / '),
              e?.packing_size_3 ?? '',
              e?.cartons_3 ?? '',
              e?.sample ? 'Yes' : '',
            ] : []),
            calcBottlesInNos(e) || e?.bottles_in_nos || '',
            calcEffForEntry(
              e,
              report.gobCount,
              slot ? slot.durationMinutes / 60 : report.durationByKey[key] ?? 1,
            ),
            e?.remarks ?? '',
          ]);
        }

        // Day Avg / Summary row — this machine's own totals only.
        const colCount = (report.hasM ? 19 : 18) + (showThirdPacking ? 4 : 0);
        const summary: any[] = new Array(colCount).fill('');
        summary[0] = {
          content: 'Day Avg / Summary',
          colSpan: 4,
          styles: { halign: 'right', fontStyle: 'bold' },
        };
        let wIdx = 4;
        wIdx++; // without name (kept blank in summary)
        summary[wIdx++] = report.dayAvgs.front;
        if (report.hasM) summary[wIdx++] = report.dayAvgs.middle;
        summary[wIdx++] = report.dayAvgs.rear;
        summary[wIdx++] = report.dayAvgs.avg;
        wIdx++; // Speed
        wIdx++; // TYPE 1 Pack Type
        wIdx++; // TYPE 1 Pack Size
        summary[wIdx++] = report.stats.totalCartons.toLocaleString();
        wIdx++; // TYPE 2 Pack Type
        wIdx++; // TYPE 2 Pack Size
        summary[wIdx++] = report.stats.totalCartonsType2.toLocaleString();
        if (showThirdPacking) {
          wIdx++; // TYPE 3 Pack Type
          wIdx++; // TYPE 3 Pack Size
          summary[wIdx++] = report.stats.totalCartonsType3.toLocaleString();
          wIdx++; // Sample (kept blank in summary)
        }
        summary[wIdx++] = report.stats.totalBottles.toLocaleString();
        summary[wIdx++] = `${report.stats.avgEff}%`;
        body.push(summary);
        bodyMeta.push({ shiftIdx: 0, grouped: false, summary: true });

        // ── Column widths + alignment ────────────────────────────────────
        // A4 landscape is 297mm wide; with 7.5mm side margins the available
        // width is 282mm. Widths stay aligned across the full page width.
        const colWidths = showThirdPacking
          ? (report.hasM
            ? [12, 16, 12, 24, 8, 11, 11, 11, 13, 12, 14, 13, 12, 14, 13, 12, 9, 9, 9, 8, 12, 12, 15]
            : [12, 16, 12, 29, 8, 12, 11, 13, 12, 14, 13, 12, 14, 13, 12, 9, 9, 9, 8, 12, 12, 20])
          : (report.hasM
            ? [12, 16, 16, 35, 8, 11, 11, 11, 13, 12, 14, 13, 12, 14, 13, 12, 12, 12, 25]
            : [12, 16, 16, 41, 8, 12, 11, 13, 12, 14, 13, 12, 14, 13, 12, 12, 12, 29]);

        const columnStyles: Record<number, any> = {};
        colWidths.forEach((w, i) => {
          const leftAligned = i === 3 || i === colWidths.length - 1;
          columnStyles[i] = { cellWidth: w, halign: leftAligned ? 'left' : 'center' };
        });

        return { machineNo: report.machineNo, head, body, bodyMeta, columnStyles };
      });

      // Compact print profiles, tried from most readable to most compact.
      // The first profile that keeps the complete table on a single A4
      // landscape page wins, so each machine keeps the same design as before.
      const printProfiles = [
        { fontSize: 7, cellPadding: 1.2, fill: 0.96 },
        { fontSize: 6.5, cellPadding: 1.0, fill: 0.94 },
        { fontSize: 6, cellPadding: 0.8, fill: 0.92 },
        { fontSize: 5.5, cellPadding: 0.6, fill: 0.90 },
        { fontSize: 5, cellPadding: 0.45, fill: 0.88 },
        { fontSize: 4.5, cellPadding: 0.3, fill: 0.86 },
        { fontSize: 4, cellPadding: 0.2, fill: 0.84 },
        { fontSize: 3.5, cellPadding: 0.1, fill: 0.82 },
        { fontSize: 3, cellPadding: 0, fill: 0.80 },
      ];

      // Applies the existing PDF report design for ONE machine on the current
      // page of `doc`.
      const drawMachineReport = (
        doc: any,
        section: typeof sections[number],
        profile: typeof printProfiles[number],
      ) => {
        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const centerX = pageW / 2;

        // Header — company name and this machine's date/day line.
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(10);
        doc.setTextColor(30, 41, 59);
        doc.text(reportHeader.company, centerX, 9, { align: 'center' });

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.text(
          `${dateAndDay}    Machine: No. ${section.machineNo}`,
          centerX,
          13.5,
          { align: 'center' },
        );

        // Distribute the body rows across the full usable page height so the
        // report fills the page without leaving a large blank area at the
        // bottom. The profile's fill factor leaves a small safety margin for
        // wrapped cell text and printer/PDF rounding.
        const availableHeight = pageH - PAGE_MARGIN_BOTTOM - TABLE_START_Y;
        const minCellHeight = Math.max(
          1.6,
          (availableHeight / (section.body.length + 1)) * profile.fill,
        );

        autoTable(doc, {
          head: section.head,
          body: section.body,
          startY: TABLE_START_Y,
          margin: {
            top: TABLE_START_Y,
            left: PAGE_MARGIN_X,
            right: PAGE_MARGIN_X,
            bottom: PAGE_MARGIN_BOTTOM,
          },
          theme: 'grid',
          includeEmptyRows: true,
          // Never split a production row across pages.
          rowPageBreak: 'avoid',
          columnStyles: section.columnStyles,
          styles: {
            fontSize: profile.fontSize,
            cellPadding: profile.cellPadding,
            minCellHeight,
            textColor: [30, 41, 59],
            lineColor: [203, 213, 225],
            lineWidth: 0.1,
            valign: 'middle',
            overflow: 'linebreak',
          },
          headStyles: {
            fillColor: [30, 41, 59],
            textColor: [255, 255, 255],
            fontStyle: 'bold',
            fontSize: profile.fontSize + 0.5,
            halign: 'center',
            minCellHeight,
          },
          alternateRowStyles: false,
          didParseCell: (data: any) => {
            if (data.section !== 'body') return;
            const meta = section.bodyMeta[data.row.index];
            if (meta?.summary) {
              data.cell.styles.fillColor = [240, 244, 250];
              data.cell.styles.fontStyle = 'bold';
            } else if (meta?.grouped) {
              // Split-group highlight, mirroring the on-screen table.
              data.cell.styles.fillColor = '#fff7e1';
            } else {
              data.cell.styles.fillColor = SHIFT_ROW_BG[meta?.shiftIdx ?? 0];
            }
          },
        });
      };

      // Pick, per machine, the most readable profile that keeps that machine's
      // complete report on exactly one page. Probes mirror the final drawing.
      const chosenProfiles = sections.map((section) => {
        for (const profile of printProfiles) {
          const probe = new jsPDF('landscape');
          drawMachineReport(probe, section, profile);
          if (probe.getNumberOfPages() === 1) return profile;
        }
        return printProfiles[printProfiles.length - 1];
      });

      // Final document: Machine 1 → 4, one report per page, explicit page
      // breaks between reports.
      const doc = new jsPDF('landscape');
      const pageMachine: number[] = [];
      sections.forEach((section, index) => {
        if (index > 0) doc.addPage();
        drawMachineReport(doc, section, chosenProfiles[index]);
        // Each section was verified to fit one page; this also keeps the
        // footer mapping correct even if a future profile ever needed more.
        while (pageMachine.length < doc.getNumberOfPages()) {
          pageMachine.push(section.machineNo);
        }
      });

      // ── Footer with the machine title + page numbering ──────────────────
      const pageCount = doc.getNumberOfPages();
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      for (let i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        doc.setFontSize(7);
        doc.setTextColor(100, 116, 139);
        doc.text(
          `Hourly Production Monitor — Machine ${pageMachine[i - 1] ?? 1} — ${dateLabel}`,
          10,
          pageH - FOOTER_Y_FROM_BOTTOM,
        );
        doc.text(`Page ${i} of ${pageCount}`, pageW - 10, pageH - FOOTER_Y_FROM_BOTTOM, { align: 'right' });
      }

      // Machine Production Print: open the generated landscape PDF in a new
      // tab so the browser's PDF viewer offers Print / Save as PDF directly.
      // The unchanged production PDF is kept as the download fallback when a
      // pop-up blocker refuses the preview window.
      const pdfUrl = doc.output('bloburl') as string;
      const previewWindow = window.open(pdfUrl, '_blank');
      if (previewWindow) {
        toast.success('Production PDF opened — use Print / Save as PDF in the preview.');
        window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60_000);
      } else {
        doc.save(`Production_Quality_Monitor_All_Machines_${dateKey}.pdf`);
        toast.success('Generated PDF for all 4 machines successfully.');
      }
    } catch (error) {
      console.error(error);
      toast.error('Failed to generate PDF. Please try again.');
    } finally {
      setIsPrinting(false);
    }
  };

  const shiftDate = (delta: number) => {
    const d = new Date(navDate);
    d.setDate(d.getDate() + delta);
    setNavDate(d);
  };

  /** Date filter — jump straight to any historical date from the picker. */
  const pickDate = (iso: string) => {
    const d = fromIso(iso);
    if (d) setNavDate(d);
  };

  const thStyle = (last = false): React.CSSProperties => ({
    padding: '8px 6px',
    color: C.headerText,
    fontWeight: 700,
    fontSize: '11px',
    letterSpacing: '0.03em',
    textTransform: 'uppercase',
    borderRight: last ? 'none' : `1px solid ${C.border}`,
    whiteSpace: 'pre-line',
    lineHeight: 1.3,
    verticalAlign: 'middle',
    textAlign: 'center',
    backgroundColor: C.headerBg,
  });

  // ── Sticky table header ────────────────────────────────────────────────
  // The two-row header stays pinned to the top of the module's content
  // scroll area (.qm-content-scroll) while the 24-hour table scrolls under
  // it, and is released naturally once the table itself has scrolled out of
  // view — sticky, never fixed. Only positioning is added — widths, padding,
  // colours and borders all still come from thStyle above.
  // The first header row gets an explicit height so the second row's sticky
  // offset always lines up with it; the 1px overlap hides any subpixel
  // seam. Both rows keep the opaque header background with a z-index above
  // the body rows so scrolling rows never show through or overlap the head.
  const QM_HEAD_ROW1_H = 34;
  const QM_HEAD_ROW2_TOP = QM_HEAD_ROW1_H - 1;
  const stickyThStyle = (top: number, last = false): React.CSSProperties => ({
    ...thStyle(last),
    position: 'sticky',
    top,
    zIndex: 20,
    backgroundColor: C.headerBg,
  });

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '5px 8px',
    fontSize: '12px',
    color: '#1e293b',
    backgroundColor: '#ffffff',
    border: `1px solid ${C.border}`,
    borderRadius: '5px',
    outline: 'none',
    transition: 'border-color 0.15s',
  };

  // Shared action-bar button styles — only the visible controls change per tab.
  const actionPrintStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 14px',
    fontSize: '12.5px', fontWeight: 700, color: '#1e293b', backgroundColor: '#ffffff',
    border: '1px solid #d1d5db', borderRadius: '6px', cursor: 'pointer',
    transition: 'background-color 0.15s',
  };
  const actionExportStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 14px',
    fontSize: '12.5px', fontWeight: 700, color: '#ffffff', backgroundColor: '#2563eb',
    border: 'none', borderRadius: '6px', cursor: 'pointer', transition: 'background-color 0.15s',
  };

  // The print header follows the view actually on paper.
  const printHeaderDetail =
    printScope === 'report' || activeMachine === 6
      ? selectedReportType === 'sqc'
        ? 'SQC/QC HOLD Report'
        : 'Numbering Report'
      : activeMachine === 5
        ? 'Speed & Weight Report'
        : activeMachine === 0
          ? 'Monthly Draw Report'
          : `Machine: No. ${activeMachine}`;

  return (
    <div
      className={`print-container qm-root p-2 md:p-3 max-w-[1920px] mx-auto animate-in fade-in duration-200${printScope ? ` printing-${printScope}` : ''}`}
      style={{
        // Stable app-like shell: header + navbar are fixed-size siblings and
        // only the content area below scrolls, so switching Machine 1-4 /
        // Daily / Monthly never moves the navigation.
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100dvh - 64px - 48px)',
        minHeight: '520px',
        width: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
      }}
    >
      <style>{`
        .qm-navbar-scroll::-webkit-scrollbar { height: 6px; }
        .qm-navbar-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 3px; }
        .qm-navbar-scroll > button, .qm-navbar-scroll > label, .qm-navbar-scroll > div { flex-shrink: 0; }
        .qm-content-scroll { scrollbar-gutter: stable; }
        .qm-table-scroll { scrollbar-gutter: stable; }
        .qm-mc-short { display: none; }
        .qm-hidden-desktop { display: none; }
        .qm-mobile-only { display: none; }
        /* One mounted report serves the selector's export + print flows. On
           screen it is only shown on the report tab; print shows it on demand. */
        .report-print-container { display: none !important; }
        .report-print-container.report-visible { display: block !important; }
        @media (max-width: 1024px) {
          /* Release the desktop app-shell lock so the page can scroll vertically on phones/tablets. */
          .qm-root.print-container {
            height: auto !important;
            min-height: 0 !important;
            max-height: none !important;
            overflow: visible !important;
            padding: 6px !important;
          }
          .qm-content-scroll {
            flex: none !important;
            height: auto !important;
            min-height: 0 !important;
            max-height: none !important;
            overflow: visible !important;
            margin-top: 6px !important;
            gap: 8px !important;
          }
          .qm-table-card {
            overflow: visible !important;
            min-width: 0 !important;
            width: 100% !important;
            max-width: 100% !important;
          }
          .qm-table-scroll {
            display: block;
            width: 100%;
            max-width: 100%;
            min-width: 0;
            overflow-x: auto !important;
            overflow-y: visible !important;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior-x: contain;
            touch-action: pan-x pan-y;
          }
          .qm-table-scroll table {
            min-width: 600px !important;
            width: 100% !important;
          }
          .qm-table-scroll th,
          .qm-table-scroll td {
            padding: 5px 4px !important;
            font-size: 11.5px !important;
          }
          .qm-col-bottle {
            width: auto !important;
            min-width: 145px !important;
          }
          .qm-col-remarks {
            width: 96px !important;
            min-width: 96px !important;
          }
          /* Sticky table headers can trap vertical swipes on mobile browsers. */
          .qm-sticky-head th {
            position: static !important;
            top: auto !important;
          }
          .qm-navbar-scroll {
            flex-direction: column !important;
            align-items: stretch !important;
            flex-wrap: nowrap !important;
            overflow-x: visible !important;
            overflow-y: visible !important;
            gap: 5px !important;
            padding: 6px !important;
            min-height: 0 !important;
          }
          .qm-nav-tabs {
            display: grid !important;
            grid-template-columns: repeat(6, minmax(0, 1fr));
            gap: 4px;
            width: 100%;
          }
          .qm-nav-machines,
          .qm-nav-views {
            display: contents !important;
          }
          .qm-nav-tabs button {
            margin: 0 !important;
            padding: 5px 2px !important;
            width: 100%;
            min-width: 0;
            font-size: 11.5px !important;
            line-height: 1.2 !important;
            white-space: nowrap !important;
            text-align: center;
          }
          .qm-mc-full { display: none !important; }
          .qm-mc-short { display: inline !important; }
          .qm-nav-secondary { display: none !important; }
          /* Single-row date picker + day navigation on mobile & tablet. */
          .qm-nav-date-actions {
            display: flex !important;
            align-items: center;
            justify-content: flex-start;
            gap: 6px;
            width: 100%;
            flex-wrap: nowrap !important;
          }
          .qm-nav-date { display: contents !important; }
          .qm-nav-date > label {
            margin-left: 0 !important;
            padding: 3px 6px !important;
            flex: 0 1 auto;
            min-width: 0;
            max-width: 155px;
            justify-content: flex-start;
            box-sizing: border-box;
          }
          .qm-nav-date > label input {
            width: 100%;
            min-width: 0 !important;
            font-size: 11px !important;
            padding: 1px 0 !important;
          }
          .qm-nav-daynav {
            display: flex !important;
            align-items: center;
            gap: 4px;
            padding: 0 !important;
            flex-shrink: 0;
          }
          .qm-nav-daynav > button {
            justify-content: center;
            padding: 4px 8px !important;
            font-size: 11px !important;
            gap: 3px !important;
            white-space: nowrap !important;
          }
          .qm-nav-spacer { display: none !important; }
          .qm-actions-desktop { display: none !important; }
        }
        @media screen and (max-width: 1024px) {
          .qm-hide-mobile { display: none !important; }
          .qm-desktop-only { display: none !important; }
          .qm-mobile-only { display: table-cell !important; }
        }
        @media (max-width: 540px) {
          .qm-nav-date-actions {
            justify-content: space-between;
            gap: 4px;
          }
          .qm-nav-date > label {
            flex: 1 1 0;
            padding: 2px 5px !important;
            gap: 2px !important;
          }
          .qm-nav-date > label > svg,
          .qm-nav-daynav > button:not(.qm-nav-refresh-btn) > svg {
            display: none !important;
          }
          .qm-nav-date > label input {
            font-size: 10.5px !important;
          }
          .qm-nav-daynav {
            gap: 3px !important;
          }
          .qm-nav-daynav > button {
            padding: 4px 5px !important;
            font-size: 10.5px !important;
          }
        }
        @media print {
          .qm-mobile-only { display: none !important; }
          .qm-hidden-desktop { display: none !important; }
          @page { size: A4 landscape; margin: 6mm 7.5mm; }
          body { margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .print-container { padding: 0 !important; max-width: none !important; animation: none !important; display: block !important; height: auto !important; min-height: 0 !important; }
          .no-print { display: none !important; }
          .qm-navbar-stable { position: static !important; }
          .qm-content-scroll { overflow: visible !important; flex: none !important; min-height: 0 !important; max-height: none !important; }
          .qm-table-card { min-width: 0 !important; page-break-inside: avoid; break-inside: avoid; }
          .qm-table-scroll { max-height: none !important; overflow: visible !important; }
          thead.qm-sticky-head th { position: static !important; }
          .print-header { display: block !important; margin-bottom: 3px !important; padding-bottom: 3px !important; }
          .print-header h2 { font-size: 11px !important; margin: 0 !important; }
          .print-header p { font-size: 9px !important; margin: 0 !important; }
          /* Report print: only the selected RePackingReport reaches the page. */
          .printing-report .qm-content-scroll > *:not(.report-print-container) { display: none !important; }
          .printing-report .report-print-container { display: block !important; }
          /* Every other print (machine production, Speed & Weight, Monthly
             Draw, or Ctrl+P) prints only the currently active view. */
          .print-container:not(.printing-report) .qm-content-scroll > *:not(.qm-active-view) { display: none !important; }
          table { font-size: 7px !important; width: 100% !important; min-width: 0 !important; table-layout: fixed !important; border-collapse: collapse !important; page-break-inside: avoid !important; break-inside: avoid !important; }
          th, td { padding: 1px 2px !important; font-size: 7px !important; line-height: 1.1 !important; }
          thead tr th { font-size: 6.5px !important; }
          input, select, textarea { border: none !important; background: transparent !important; padding: 0 !important; font-size: 7px !important; color: #1e293b !important; -webkit-appearance: none !important; appearance: none !important; box-shadow: none !important; outline: none !important; }
          select::-ms-expand { display: none !important; }
          tbody button, td button { display: none !important; }
          tr { page-break-inside: avoid !important; break-inside: avoid !important; page-break-after: auto; }
          thead { display: table-header-group; }
          table, tbody { page-break-inside: avoid !important; break-inside: avoid !important; }
        }
      `}</style>

      {/* Print-only header — company name and report date only */}
      <div className="print-header" style={{ display: 'none', marginBottom: '6px', textAlign: 'center', borderBottom: '2px solid #1e293b', paddingBottom: '6px' }}>
        <h2 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#1e293b' }}>
          {COMPANY_NAME}
        </h2>
        <p style={{ margin: '2px 0 0', fontSize: '11px', color: '#64748b' }}>
          {activeMachine === 0 ? `Month: ${monthlyDrawLabel}` : `Date: ${dateLabel}`} | {printHeaderDetail}
        </p>
      </div>
      {/* Shift Assignment cards
      <div className="no-print" style={{ display: 'flex', gap: '10px', marginBottom: '14px' }}>
        {DB_SHIFT_MASTER.map((sh, i) => {
          const assignment = getShiftAssignment(sh.shift_id);
          return (
            <div
              key={sh.shift_id}
              style={{
                flex: 1,
                backgroundColor: SHIFT_ROW_BG[i],
                border: `1px solid ${SHIFT_BORDERS[i]}`,
                borderRadius: '8px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  backgroundColor: SHIFT_CELL_BG[i],
                  borderBottom: `1px solid ${SHIFT_BORDERS[i]}`,
                  padding: '6px 12px',
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: '8px',
                }}
              >
                <span style={{ fontSize: '12px', fontWeight: 700, color: SHIFT_CELL_COLOR[i], letterSpacing: '0.04em', textTransform: 'uppercase' }}>
                  {sh.shift_name}
                </span>
                <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 400 }}>{sh.display_time}</span>
              </div>
              <div style={{ padding: '8px 12px', display: 'flex', gap: '10px' }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: '10px', fontWeight: 600, color: '#64748b', letterSpacing: '0.06em', textTransform: 'uppercase', marginBottom: '3px' }}>
                    Supervisor
                  </div>
                  <input
                    type="text"
                    value={assignment.supervisor}
                    disabled={!canEdit}
                    onChange={(e) => patchShiftAssignment(sh.shift_id, { supervisor: e.target.value })}
                    placeholder={canEdit ? 'Enter supervisor name...' : ''}
                    style={inputStyle}
                    onFocus={(e) => { e.currentTarget.style.borderColor = '#2563eb'; }}
                    onBlur={(e) => { e.currentTarget.style.borderColor = C.border; }}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: '10px', fontWeight: 600, color: '#64748b', letterSpacing: '0.06em', textTransform: 'uppercase', marginBottom: '3px' }}>
                    Executive
                  </div>
                  <input
                    type="text"
                    value={assignment.executive}
                    disabled={!canEdit}
                    onChange={(e) => patchShiftAssignment(sh.shift_id, { executive: e.target.value })}
                    placeholder={canEdit ? 'Enter executive name...' : ''}
                    style={inputStyle}
                    onFocus={(e) => { e.currentTarget.style.borderColor = '#2563eb'; }}
                    onBlur={(e) => { e.currentTarget.style.borderColor = C.border; }}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div> */}

      {/* Stable navigation bar — single header row: tabs, date controls, actions */}
      <div className="no-print qm-navbar-stable" style={{ flexShrink: 0, width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: '10px', boxShadow: '0 1px 4px rgba(0,0,0,0.05)', overflow: 'hidden' }}>
        {loadErrors[dateKey] && (
          <div style={{ padding: '6px 10px 0 10px', backgroundColor: '#f8fafc' }}>
            <p style={{ margin: 0, fontSize: '12px', color: '#b91c1c', backgroundColor: '#fef2f2', border: '1px solid #fecaca', borderRadius: '6px', padding: '6px 10px', display: 'inline-block' }}>
              {loadErrorDetails[dateKey]
                ? `Could not load saved data — ${loadErrorDetails[dateKey]} The grid may be out of date.`
                : 'Could not reach the server — showing an empty grid. Edits made now cannot be saved until the connection is restored.'}
            </p>
          </div>
        )}
        <div className="no-print qm-navbar-scroll" style={{ display: 'flex', alignItems: 'center', padding: '0 8px', backgroundColor: '#f8fafc', gap: '2px', flexShrink: 0, width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', minHeight: '52px', flexWrap: 'nowrap', overflowX: 'auto', overflowY: 'hidden' }}>
          <div className="qm-nav-tabs" style={{ display: 'contents' }}>
            <div className="qm-nav-machines" style={{ display: 'contents' }}>
              {DB_MACHINE_MASTER.map((m) => {
                const active = activeMachine === m.machine_no;
                return (
                  <button
                    key={m.machine_no}
                    onClick={() => setActiveMachine(m.machine_no)}
                    style={{
                      padding: '7px 18px',
                      margin: '8px 4px',
                      fontSize: '13px',
                      fontWeight: 700,
                      color: active ? '#ffffff' : C.textMuted,
                      backgroundColor: active ? '#2563eb' : 'transparent',
                      border: `1px solid ${active ? '#2563eb' : C.border}`,
                      borderRadius: '6px',
                      cursor: 'pointer',
                      transition: 'all 0.15s',
                      outline: 'none',
                      whiteSpace: 'nowrap',
                    }}
                    onMouseEnter={(e) => { if (!active) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                    onMouseLeave={(e) => { if (!active) e.currentTarget.style.backgroundColor = 'transparent'; }}
                  >
                    <span className="qm-mc-full">Machine {m.machine_no}</span>
                    <span className="qm-mc-short">M{m.machine_no}</span>
                  </button>
                );
              })}
            </div>

            <div className="qm-nav-views" style={{ display: 'contents' }}>
              {/* SQC/QC HOLD + NUMBERING — Re-Packing Report views, reachable
                  straight from the main navigation bar (same styling as the
                  other nav buttons). Both open the Re-Packing Report (machine
                  view 6) and select its layout. */}
              <button
                onClick={() => { setSelectedReportType('sqc'); setActiveMachine(6); }}
                style={{
                  padding: '7px 18px',
                  margin: '8px 4px',
                  fontSize: '13px',
                  fontWeight: 700,
                  color: activeMachine === 6 && selectedReportType === 'sqc' ? '#ffffff' : C.textMuted,
                  backgroundColor: activeMachine === 6 && selectedReportType === 'sqc' ? '#2563eb' : 'transparent',
                  border: `1px solid ${activeMachine === 6 && selectedReportType === 'sqc' ? '#2563eb' : C.border}`,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                  outline: 'none',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={(e) => { if (!(activeMachine === 6 && selectedReportType === 'sqc')) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                onMouseLeave={(e) => { if (!(activeMachine === 6 && selectedReportType === 'sqc')) e.currentTarget.style.backgroundColor = 'transparent'; }}
              >
                <span className="qm-mc-full">SQC/QC HOLD</span>
                <span className="qm-mc-short">SQC</span>
              </button>
              <button
                onClick={() => { setSelectedReportType('numbering'); setActiveMachine(6); }}
                style={{
                  padding: '7px 18px',
                  margin: '8px 4px',
                  fontSize: '13px',
                  fontWeight: 700,
                  color: activeMachine === 6 && selectedReportType === 'numbering' ? '#ffffff' : C.textMuted,
                  backgroundColor: activeMachine === 6 && selectedReportType === 'numbering' ? '#2563eb' : 'transparent',
                  border: `1px solid ${activeMachine === 6 && selectedReportType === 'numbering' ? '#2563eb' : C.border}`,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                  outline: 'none',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={(e) => { if (!(activeMachine === 6 && selectedReportType === 'numbering')) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                onMouseLeave={(e) => { if (!(activeMachine === 6 && selectedReportType === 'numbering')) e.currentTarget.style.backgroundColor = 'transparent'; }}
              >
                <span className="qm-mc-full">NUMBERING</span>
                <span className="qm-mc-short">NUM</span>
              </button>
              <button
                className="qm-nav-secondary"
                onClick={() => setActiveMachine(5)}
                style={{
                  padding: '7px 18px',
                  margin: '8px 4px',
                  fontSize: '13px',
                  fontWeight: 700,
                  color: activeMachine === 5 ? '#ffffff' : C.textMuted,
                  backgroundColor: activeMachine === 5 ? '#2563eb' : 'transparent',
                  border: `1px solid ${activeMachine === 5 ? '#2563eb' : C.border}`,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                  outline: 'none',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={(e) => { if (activeMachine !== 5) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                onMouseLeave={(e) => { if (activeMachine !== 5) e.currentTarget.style.backgroundColor = 'transparent'; }}
              >
                Speed & Weight
              </button>
              <button
                className="qm-nav-secondary"
                onClick={() => setActiveMachine(0)}
                style={{
                  padding: '7px 18px',
                  margin: '8px 4px',
                  fontSize: '13px',
                  fontWeight: 700,
                  color: activeMachine === 0 ? '#ffffff' : C.textMuted,
                  backgroundColor: activeMachine === 0 ? '#2563eb' : 'transparent',
                  border: `1px solid ${activeMachine === 0 ? '#2563eb' : C.border}`,
                  borderRadius: '6px',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                  outline: 'none',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={(e) => { if (activeMachine !== 0) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                onMouseLeave={(e) => { if (activeMachine !== 0) e.currentTarget.style.backgroundColor = 'transparent'; }}
              >
                Monthly Draw
              </button>
            </div>
          </div>

          <div className="qm-nav-date-actions" style={{ display: 'contents' }}>
            <div className="qm-nav-date" style={{ display: 'contents' }}>
              {/* Date filter — day picker for day tabs, month selector for Monthly Draw */}
            <label
              style={{
                display: 'flex', alignItems: 'center', gap: '5px', padding: '3px 8px',
                fontSize: '12px', fontWeight: 700, color: C.textMuted,
                backgroundColor: C.white,
                border: `1px solid ${C.border}`, borderRadius: '6px', cursor: 'pointer',
                whiteSpace: 'nowrap', transition: 'background-color 0.15s', marginLeft: '6px',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = C.white; }}
              title={activeMachine === 0 ? monthlyDrawLabel : dateLabel}
            >
              <CalendarDays className="w-3.5 h-3.5" style={{ color: '#64748b', flexShrink: 0 }} />
              {activeMachine === 0 ? (
                <input
                  type="month"
                  aria-label="Select Month"
                  title={monthlyDrawLabel}
                  value={monthlyDrawMonth}
                  onChange={(e) => { if (/^\d{4}-\d{2}$/.test(e.target.value)) setMonthlyDrawMonth(e.target.value); }}
                  style={{
                    border: 'none', outline: 'none', background: 'transparent',
                    fontSize: '12px', fontWeight: 700, color: '#1e293b',
                    padding: '2px 0', cursor: 'pointer',
                    minWidth: '118px',
                  }}
                />
              ) : (
                <input
                  type="date"
                  aria-label="Select Date"
                  title={dateLabel}
                  value={dateKey}
                  onChange={(e) => pickDate(e.target.value)}
                  style={{
                    border: 'none', outline: 'none', background: 'transparent',
                    fontSize: '12px', fontWeight: 700, color: '#1e293b',
                    padding: '2px 0', cursor: 'pointer',
                  }}
                />
              )}
            </label>

            {/* Date navigation (hidden for Monthly Draw month view) */}
            {activeMachine !== 0 && (
              <div className="qm-nav-daynav" style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '0 6px' }}>
                <button
                  onClick={() => shiftDate(-1)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '4px', padding: '5px 11px',
                    fontSize: '12px', fontWeight: 700, color: C.textMuted, backgroundColor: 'transparent',
                    border: `1px solid ${C.border}`, borderRadius: '6px', cursor: 'pointer',
                    whiteSpace: 'nowrap', transition: 'background-color 0.15s',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  <span style={{ fontSize: '14px', lineHeight: 1 }}>&lt;</span> Previous Day
                </button>

                <button
                  onClick={() => setNavDate(new Date())}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 12px',
                    fontSize: '12px', fontWeight: 700,
                    color: isToday ? '#2563eb' : C.textMuted,
                    backgroundColor: isToday ? '#eff6ff' : 'transparent',
                    border: `1px solid ${isToday ? '#bfdbfe' : C.border}`,
                    borderRadius: '6px', cursor: 'pointer', whiteSpace: 'nowrap',
                    transition: 'background-color 0.15s',
                  }}
                  onMouseEnter={(e) => { if (!isToday) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                  onMouseLeave={(e) => { if (!isToday) e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  <CalendarDays className="w-3.5 h-3.5" /> Today
                </button>

                <button
                  onClick={() => shiftDate(1)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '4px', padding: '5px 11px',
                    fontSize: '12px', fontWeight: 700, color: C.textMuted, backgroundColor: 'transparent',
                    border: `1px solid ${C.border}`, borderRadius: '6px', cursor: 'pointer',
                    whiteSpace: 'nowrap', transition: 'background-color 0.15s',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  Next Day <span style={{ fontSize: '14px', lineHeight: 1 }}>&gt;</span>
                </button>

                <button
                  type="button"
                  onClick={handleManualRefresh}
                  disabled={refreshing}
                  className="no-print qm-nav-refresh-btn"
                  title="Refresh table and reports"
                  aria-label="Refresh"
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '5px 8px',
                    fontSize: '12px', fontWeight: 700, color: C.textMuted, backgroundColor: 'transparent',
                    border: `1px solid ${C.border}`, borderRadius: '6px',
                    cursor: refreshing ? 'not-allowed' : 'pointer',
                    whiteSpace: 'nowrap', transition: 'background-color 0.15s',
                    alignSelf: 'stretch',
                    opacity: refreshing ? 0.6 : 1,
                  }}
                  onMouseEnter={(e) => { if (!refreshing) e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                </button>
              </div>
            )}
          </div>

          <div className="qm-nav-spacer" style={{ flex: '1 0 8px' }} />

          {/* Right edge: Print / Export (desktop) */}
          <div className="qm-actions-desktop" style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '8px', flexShrink: 0 }}>
            {activeMachine === 6 && (
              <>
                <button
                  onClick={handlePrintReport}
                  title={`Print ${selectedReportType === 'sqc' ? 'SQC/QC HOLD' : 'Numbering'} Report`}
                  style={actionPrintStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
                >
                  <Printer className="w-3.5 h-3.5" /> Print
                </button>
                <button
                  onClick={handleExportReport}
                  title={`Export ${selectedReportType === 'sqc' ? 'SQC/QC HOLD' : 'Numbering'} Report to Excel`}
                  style={actionExportStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#1d4ed8'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#2563eb'; }}
                >
                  <Download className="w-3.5 h-3.5" /> Export
                </button>
              </>
            )}

            {activeMachine >= 1 && activeMachine <= 4 && (
              <>
                <button
                  onClick={handlePrint}
                  disabled={isPrinting}
                  title="Print / Save the machine production PDF"
                  style={{ ...actionPrintStyle, cursor: isPrinting ? 'wait' : 'pointer' }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
                >
                  <Printer className="w-3.5 h-3.5" /> {isPrinting ? 'Preparing PDF…' : 'Print'}
                </button>
                <button
                  onClick={handleExport}
                  title="Export all 4 machines to Excel"
                  style={actionExportStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#1d4ed8'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#2563eb'; }}
                >
                  <Download className="w-3.5 h-3.5" /> Export
                </button>
              </>
            )}

            {(activeMachine === 5 || activeMachine === 0) && (
              <>
                <button
                  onClick={handlePrintOther}
                  title={`Print ${activeMachine === 5 ? 'Speed & Weight' : 'Monthly Draw'} Report`}
                  style={actionPrintStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
                >
                  <Printer className="w-3.5 h-3.5" /> Print
                </button>
                <button
                  onClick={() => {
                    if (activeMachine === 5) {
                      if (!dswrExportRef.current) {
                        toast.error('Speed & Weight report is not ready yet.');
                        return;
                      }
                      dswrExportRef.current.exportCsv();
                    } else {
                      if (!amrExportRef.current) {
                        toast.error('Monthly Draw report is not ready yet.');
                        return;
                      }
                      amrExportRef.current.exportCsv();
                    }
                  }}
                  title={`Export ${activeMachine === 5 ? 'Speed & Weight' : 'Monthly Draw'} to Excel`}
                  style={actionExportStyle}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#1d4ed8'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#2563eb'; }}
                >
                  <Download className="w-3.5 h-3.5" /> Export
                </button>
              </>
            )}
          </div>
          </div>
        </div>
      </div>

      {/* Scrollable / dynamic content area — only this region changes size/scrolls */}
      <div className="qm-content-scroll" style={{ flex: 1, minHeight: 0, minWidth: 0, width: '100%', maxWidth: '100%', boxSizing: 'border-box', overflow: 'auto', marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '12px', paddingBottom: '4px' }}>

        {activeMachine >= 1 && activeMachine <= 4 && (
        <div className="qm-table-card qm-production-print-target qm-active-view" style={{ backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: '10px', boxShadow: '0 1px 4px rgba(0,0,0,0.05)', overflow: 'clip', flexShrink: 0, minWidth: `${(hasM ? 1326 : 1266) + (showThirdPacking ? 158 : 0)}px`, width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}>
        {/* Table — no scroll container in this chain: the sticky header must
            resolve against .qm-content-scroll (the module's single scrollport),
            so it stays pinned for the whole 24-hour table and only disappears
            once the table has scrolled out of view. overflow: clip on the card
            above keeps the rounded corners without creating a scrollport. */}
<div
  className="qm-table-scroll"
  style={{
    minWidth: 0,
    width: '100%',
    maxWidth: '100%',
    boxSizing: 'border-box'
  }}
>          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: `${(hasM ? 1324 : 1264) + (showThirdPacking ? 158 : 0)}px` }}>
            <thead className="qm-sticky-head">
              <tr style={{ backgroundColor: C.headerBg, height: QM_HEAD_ROW1_H }}>
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '48px', borderBottom: `2px solid ${C.border}`, padding: '9px 4px' }}>Shift</th>
                <th rowSpan={2} className="qm-hide-mobile" title={columnLocked ? 'Checkbox column is locked — row checkboxes cannot be changed' : 'Lock / unlock row'} style={{ ...stickyThStyle(0), width: '34px', borderBottom: `2px solid ${C.border}`, padding: '9px 2px', backgroundColor: columnLocked ? '#fee2e2' : C.headerBg, color: columnLocked ? '#b91c1c' : undefined }}>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px' }}>
                    <button
                      type="button"
                      onClick={() => setShowProductionTimeline((v) => !v)}
                      title={showProductionTimeline ? 'Hide Production Timeline' : 'Show Production Timeline'}
                      aria-pressed={showProductionTimeline}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '20px',
                        height: '20px',
                        padding: 0,
                        backgroundColor: 'transparent',
                        border: 'none',
                        borderRadius: '4px',
                        color: '#64748b',
                        cursor: 'pointer',
                        lineHeight: 1,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#e2e8f0'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                    >
                      {showProductionTimeline ? <EyeOff size={14} strokeWidth={2} /> : <Eye size={14} strokeWidth={2} />}
                    </button>
                    {columnLocked && <span style={{ fontSize: '10px', lineHeight: 1, userSelect: 'none' }}>🔒</span>}
                  </div>
                </th>
                <th rowSpan={2} title="Production Timeline" className={showProductionTimeline ? 'qm-hide-mobile' : 'qm-hidden-desktop qm-hide-mobile'} style={{ ...stickyThStyle(0), width: '64px', borderBottom: `2px solid ${C.border}`, padding: '4px 2px', lineHeight: 1.15 }}>Production<br />Timeline</th>
                <th rowSpan={2} title="Packing Timeline" style={{ ...stickyThStyle(0), width: '64px', borderBottom: `2px solid ${C.border}`, padding: '4px 2px', lineHeight: 1.15 }}>Packing<br />Timeline</th>
                <th rowSpan={2} className="qm-col-bottle" style={{ ...stickyThStyle(0), width: '200px', borderBottom: `2px solid ${C.border}`, padding: '9px 10px', textAlign: 'left' }}>Bottle Name</th>
                <th rowSpan={2} title="without name" className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '48px', borderBottom: `2px solid ${C.border}`, padding: '4px 2px', fontSize: '9px', lineHeight: 1.2, whiteSpace: 'normal' }}>without<br />name</th>
                <th colSpan={hasM ? 3 : 2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), borderBottom: `1px solid ${C.border}` }}>Weight (gms)</th>
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '40px', borderBottom: `2px solid ${C.border}`, color: '#475569' }}>Avg Weight</th>
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '40px', borderBottom: `2px solid ${C.border}` }}>{'Speed\n/Min'}</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '34px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nType'}</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nSize'}</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>Cartons</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '34px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nType'}</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nSize'}</th>
                <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>Cartons</th>
                {showThirdPacking && (
                  <>
                    <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '34px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nType'}</th>
                    <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>{'Pack\nSize'}</th>
                    <th rowSpan={2} className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '40px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}` }}>Cartons</th>
                    <th rowSpan={2} title="Sample" className="qm-hide-mobile" style={{ ...stickyThStyle(0), width: '44px', backgroundColor: '#f8fdff', borderBottom: `2px solid ${C.border}`, padding: '4px 2px', fontSize: '9px', lineHeight: 1.2, whiteSpace: 'normal' }}>Sample</th>
                  </>
                )}
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '40px', borderBottom: `2px solid ${C.border}` }}>{'Bottles\nin Pieces'}</th>
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '40px', borderBottom: `2px solid ${C.border}` }}>Pieces EFF%</th>
                <th rowSpan={2} className="qm-col-remarks" style={{ ...stickyThStyle(0), width: '160px', textAlign: 'left', borderBottom: `2px solid ${C.border}` }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>Remarks</span>
                    <span style={{ position: 'relative', display: 'inline-flex' }}>
                      <button
                        type="button"
                        onClick={() => setShowThirdPacking((v) => !v)}
                        aria-label={showThirdPacking ? 'Hide third packing columns' : 'Show third packing columns'}
                        aria-pressed={showThirdPacking}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '20px',
                          height: '20px',
                          padding: 0,
                          backgroundColor: 'transparent',
                          border: 'none',
                          borderRadius: '4px',
                          color: '#64748b',
                          cursor: 'pointer',
                          lineHeight: 1,
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = '#e2e8f0';
                          setThirdPackingToggleHovered(true);
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = 'transparent';
                          setThirdPackingToggleHovered(false);
                        }}
                      >
                        {showThirdPacking ? <EyeOff size={14} strokeWidth={2} /> : <Eye size={14} strokeWidth={2} />}
                      </button>
                      {thirdPackingToggleHovered && (
                        <span
                          style={{
                            position: 'absolute',
                            top: '100%',
                            right: 0,
                            marginTop: '4px',
                            padding: '2px 6px',
                            backgroundColor: '#1e293b',
                            color: '#ffffff',
                            fontSize: '10px',
                            fontWeight: 500,
                            lineHeight: 1.4,
                            borderRadius: '4px',
                            whiteSpace: 'nowrap',
                            pointerEvents: 'none',
                            zIndex: 10,
                          }}
                        >
                          {showThirdPacking ? 'hide 3rd packing' : 'show third packing'}
                        </span>
                      )}
                    </span>
                  </div>
                </th>
              </tr>
              <tr className="qm-hide-mobile" style={{ backgroundColor: C.headerBg }}>
                <th className="qm-hide-mobile" style={{ ...stickyThStyle(QM_HEAD_ROW2_TOP), width: '50px', fontSize: '10px', borderBottom: `2px solid ${C.border}`, color: '#475569' }}>F</th>
                {hasM && <th className="qm-hide-mobile" style={{ ...stickyThStyle(QM_HEAD_ROW2_TOP), width: '50px', fontSize: '10px', borderBottom: `2px solid ${C.border}`, color: '#475569' }}>M</th>}
                <th className="qm-hide-mobile" style={{ ...stickyThStyle(QM_HEAD_ROW2_TOP), width: '50px', fontSize: '10px', borderBottom: `2px solid ${C.border}`, color: '#475569' }}>R</th>
              </tr>
            </thead>
            <tbody>
              {visibleDisplayKeys.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    style={{
                      padding: '16px 12px',
                      textAlign: 'center',
                      fontSize: '12px',
                      fontWeight: 500,
                      color: C.textMuted,
                      backgroundColor: C.white,
                      borderBottom: `1px solid ${C.border}`,
                    }}
                  >
                    No hourly production entries recorded for {dateLabel}.
                  </td>
                </tr>
              ) : (() => {
                const seen = new Set<number>();
                return visibleDisplayKeys.map((time) => {
                  const shiftIdx = shiftIdxByKey[time] ?? 0;
                  // The shift cell belongs to the first displayed row of the
                  // block, including a pre-9 AM split row placed above 9 AM.
                  const isFirstInShift = !seen.has(shiftIdx);
                  seen.add(shiftIdx);
                  const entry = activeRows[time];
                  // Show actions on entries where the upcoming hourly slot is empty,
                  // and always on the last/latest production entry.
                  const isActiveEntry = time === activeEntryTime;
                  const canShowPlus = canExtendFromTime(time, activeRows) || isActiveEntry;
                  const bottleName = entry?.bottle_id
                    ? bottleNameById.get(entry.bottle_id) ?? entry.bottle_id
                    : '';
                  // The database flag decides: one row can never lock another.
                  const rowLocked = !!entry?.is_locked;
                  const split = isSplitKey(time);
                  const pos = displayKeys.indexOf(time);
                  const prevKey = pos > 0 ? displayKeys[pos - 1] : time;
                  const slot = timelineSlots[time];
                  const displayTime = slot
                    ? formatIntervalDisplayLabel(slot.start, slot.end)
                    : getIntervalDisplayForKey(displayKeys, time, entry);
                  const productionSlot = productionTimeSlots[time];
                  const productionTime = productionSlot
                    ? formatProductionIntervalLabel(productionSlot.start, productionSlot.end)
                    : undefined;
                  const shiftId = shiftIdx + 1;
                  const layerOutRaw = layerOutInputs[dateKey]?.[String(activeMachine)]?.[String(shiftId)] ?? '';
                  const layerOutError = parseLayerOutInput(layerOutRaw).error;
                  // Lehr Out lock: the shift's own final hourly row — the one
                  // whose checkbox save persists this shift's Lehr Out value —
                  // decides. Checked (saved) locks the input for this shift
                  // only; unchecked opens it again. Each shift is independent.
                  const layerOutLocked = isFirstInShift
                    && !!activeRows[SHIFT_LAST_HOURLY_KEY[shiftId]]?.is_locked;

                  return (
                    <QualityTimeRow
                      key={time}
                      time={time}
                      machineNo={activeMachine}
                      displayTime={displayTime}
                      productionTime={productionTime}
                      showProductionTime={showProductionTimeline}
                      showThirdPacking={showThirdPacking}
                      isSplitRow={split}
                      // Same dynamic check for EVERY row — including the first
                      // row. The interval comes from the Lehr-Out-adjusted
                      // timeline slot, so no time/key/index is special-cased.
                      canSplit={(slot?.durationMinutes ?? 0) > 0}
                      rowSpan={visibleShiftBlockCounts[shiftIdx] ?? 1}
                      durationHours={
                        slot ? slot.durationMinutes / 60 : durationByKey[time] ?? 1
                      }
                      periodStart={slot?.start ?? entry?.period_start ?? prevKey}
                      periodEnd={slot?.end ?? entry?.period_end ?? time}
                      onSplit={openSplitDialog}
                      onDeleteSplit={deleteSplitRow}
                      shiftIdx={shiftIdx}
                      isFirstInShift={isFirstInShift}
                      entry={entry}
                      gobCount={gobCount}
                      hasM={hasM}
                      bottleOptions={bottleOptions}
                      allDefectNames={allDefectNames}
                      defectGroups={defectGroups}
                      loadingDefects={loadingDefects}
                      selectBottle={selectBottle}
                      patchEntry={patchEntry}
                      copyRowDown={copyRowDown}
                      removeBottle={removeBottle}
                      canEdit={canEdit}
                      isActiveEntry={isActiveEntry}
                      canShowPlus={canShowPlus}
                      bottleName={bottleName}
                      locked={rowLocked}
                      toggleRowLock={toggleRowLock}
                      columnLocked={columnLocked}
                      layerOutValue={isFirstInShift ? layerOutRaw : undefined}
                      layerOutError={isFirstInShift ? layerOutError : undefined}
                      onLayerOutChange={isFirstInShift ? setLayerOutInput : undefined}
                      layerOutLocked={isFirstInShift ? layerOutLocked : undefined}
                    />
                  );
                });
              })()}

              {/* Day Avg / Summary row */}
              <tr style={{ backgroundColor: '#f0f4fa', borderTop: `2px solid ${C.border}` }}>
                <td colSpan={showProductionTimeline ? 5 : 4} className="qm-desktop-only" style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 700, fontSize: '11px', color: '#334155', letterSpacing: '0.06em', textTransform: 'uppercase', borderRight: `1px solid ${C.border}`, whiteSpace: 'nowrap' }}>
                  Day Avg / Summary
                </td>
                <td colSpan={3} className="qm-mobile-only" style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 700, fontSize: '11px', color: '#334155', letterSpacing: '0.06em', textTransform: 'uppercase', borderRight: `1px solid ${C.border}`, whiteSpace: 'nowrap' }}>
                  Day Avg / Summary
                </td>
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', textAlign: 'center', fontWeight: 700, fontSize: '12px', color: '#1e293b', borderRight: `1px solid ${C.border}` }}>
                  {dayAvgs.front}
                </td>
                {hasM && (
                  <td className="qm-hide-mobile" style={{ padding: '8px 6px', textAlign: 'center', fontWeight: 700, fontSize: '12px', color: '#1e293b', borderRight: `1px solid ${C.border}` }}>
                    {dayAvgs.middle}
                  </td>
                )}
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', textAlign: 'center', fontWeight: 700, fontSize: '12px', color: '#1e293b', borderRight: `1px solid ${C.border}` }}>
                  {dayAvgs.rear}
                </td>
                <td style={{ padding: '8px 6px', textAlign: 'center', borderRight: `1px solid ${C.border}` }}>
                  {dayAvgs.avg ? (
                    <span style={{ display: 'inline-block', backgroundColor: '#334155', color: '#ffffff', borderRadius: '4px', padding: '2px 7px', fontWeight: 700, fontSize: '12px' }}>
                      {dayAvgs.avg}
                    </span>
                  ) : ''}
                </td>
                <td style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700, color: '#1e293b', fontSize: '13px', borderRight: `1px solid ${C.border}` }}>
                  {stats.totalCartons.toLocaleString()}
                </td>
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700, color: '#1e293b', fontSize: '13px', borderRight: `1px solid ${C.border}` }}>
                  {stats.totalCartonsType2.toLocaleString()}
                </td>
                {showThirdPacking && (
                  <>
                    <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                    <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                    <td className="qm-hide-mobile" style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700, color: '#1e293b', fontSize: '13px', borderRight: `1px solid ${C.border}` }}>
                      {stats.totalCartonsType3.toLocaleString()}
                    </td>
                    <td className="qm-hide-mobile" style={{ padding: '8px 6px', borderRight: `1px solid ${C.border}` }} />
                  </>
                )}
                <td style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700, color: '#1e293b', fontSize: '13px', borderRight: `1px solid ${C.border}` }}>
                  {stats.totalBottles.toLocaleString()}
                </td>
                <td style={{ padding: '8px 10px', textAlign: 'center', borderRight: `1px solid ${C.border}` }}>
                  <span style={{ display: 'inline-block', backgroundColor: '#2563eb', color: '#ffffff', borderRadius: '4px', padding: '2px 8px', fontWeight: 700, fontSize: '12px' }}>
                    {stats.avgEff}%
                  </span>
                </td>
                <td style={{ padding: '8px 10px' }} />
              </tr>
            </tbody>
            {/* Column-level Lock footer: the Lock checkbox lives underneath the
                row-checkbox column, below all production + summary rows. It only
                guards whether row checkboxes can be changed — it never writes,
                overwrites or deletes row data. Row-level is_locked behaviour is
                unchanged. */}
            <tfoot>
              <tr style={{ backgroundColor: columnLocked ? '#e8e8e8' : '#f8fafc', borderTop: `2px solid ${C.border}` }}>
                <td style={{ width: '48px', borderRight: `1px solid ${C.border}` }} />
                <td className="qm-hide-mobile" style={{ width: '34px', padding: '8px 2px', textAlign: 'center', verticalAlign: 'middle', backgroundColor: columnLocked ? '#e8e8e8' : undefined }}>
                  <input
                    type="checkbox"
                    checked={columnLocked}
                    disabled={!canEdit}
                    onChange={toggleColumnLock}
                    title={columnLocked ? 'Unlock the checkbox column' : 'Lock the checkbox column'}
                    style={{ accentColor: '#dc2626', width: '14px', height: '14px', cursor: canEdit ? 'pointer' : 'not-allowed', verticalAlign: 'middle' }}
                  />
                  <div style={{ fontSize: '10px', fontWeight: 700, color: columnLocked ? '#b91c1c' : '#64748b', letterSpacing: '0.04em', marginTop: '2px', userSelect: 'none' }}>
                    Lock
                  </div>
                </td>
                <td colSpan={(hasM ? 18 : 17) - (showProductionTimeline ? 0 : 1) + (showThirdPacking ? 4 : 0)} className="qm-desktop-only" style={{ padding: '8px 10px', fontSize: '11.5px', fontWeight: columnLocked ? 600 : 400, color: columnLocked ? '#b91c1c' : '#94a3b8' }}>
                  {columnLocked ? 'Column locked — row checkboxes cannot be changed.' : ''}
                </td>
                <td colSpan={7} className="qm-mobile-only" style={{ padding: '8px 10px', fontSize: '11.5px', fontWeight: columnLocked ? 600 : 400, color: columnLocked ? '#b91c1c' : '#94a3b8' }}>
                  {columnLocked ? 'Column locked — row checkboxes cannot be changed.' : ''}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        </div>
        )}

        {activeMachine >= 1 && activeMachine <= 4 && (
          <QualityReport ref={qualityReportRef} date={navDate} />
        )}

        {activeMachine === 5 && (
          <div className="qm-active-view">
            <DailyMcSpeedWeightReport ref={dswrExportRef} date={navDate} />
          </div>
        )}

        {activeMachine === 0 && (
          <div className="qm-active-view">
            <AllMachineReport ref={amrExportRef} date={navDate} monthValue={monthlyDrawMonth} />
          </div>
        )}

        {/* One report instance serves all three flows: the report tab shows it
            normally, the selector's export reads its on-screen rows, and a
            report print shows only this container via @media print. */}
        <div className={`report-print-container qm-active-view${activeMachine === 6 ? ' report-visible' : ''}`}>
          <RePackingReport
            date={navDate}
            layout={selectedReportType}
            onLayoutChange={setSelectedReportType}
            canEdit={canEdit}
            onExportDataReady={handleReportDataReady}
          />
        </div>

      </div>

      {pendingJobChange && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.45)', zIndex: 1000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={pendingJobChange.kind === 'remove' ? 'Confirm row deletion' : 'Confirm job change'}
            style={{
              backgroundColor: '#ffffff', borderRadius: '10px',
              boxShadow: '0 12px 32px rgba(0,0,0,0.2)',
              border: '1px solid #e2e8f0',
              width: '100%', maxWidth: '380px',
              padding: '20px',
            }}
          >
            <div style={{ fontSize: '14px', fontWeight: 700, color: '#1e293b', marginBottom: '8px' }}>
              {pendingJobChange.kind === 'remove' ? 'Confirm row deletion' : 'Confirm job change'}
            </div>
            <div style={{ fontSize: '13px', color: '#475569', marginBottom: '18px' }}>
              {pendingJobChange.kind === 'remove'
                ? `This will permanently delete the row ${getIntervalDisplayForKey(displayKeys, pendingJobChange.time, activeRows[pendingJobChange.time])} from the database. This cannot be undone. Are you sure?`
                : 'Are you sure you want to change the JOB?'}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>

              <button
                onClick={confirmJobChange}
                style={{
                  padding: '7px 18px', fontSize: '13px', fontWeight: 600,
                  color: '#ffffff', backgroundColor: '#2563eb',
                  border: 'none', borderRadius: '6px',
                  cursor: 'pointer',
                }}
              >
                Yes
              </button>
              <button
                onClick={cancelJobChange}
                style={{
                  padding: '7px 18px', fontSize: '13px', fontWeight: 500,
                  color: '#475569', backgroundColor: '#ffffff',
                  border: '1px solid #cbd5e1', borderRadius: '6px',
                  cursor: 'pointer',
                }}
              >
                No
              </button>
              
            </div>
          </div>
        </div>
      )}

      {splitTarget && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.45)', zIndex: 1000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Split ${splitDialogTitle}`}
            style={{
              backgroundColor: '#ffffff', borderRadius: '10px',
              boxShadow: '0 12px 32px rgba(0,0,0,0.2)',
              border: '1px solid #e2e8f0',
              width: '100%', maxWidth: '380px',
              padding: '20px',
            }}
          >
            <div style={{ fontSize: '14px', fontWeight: 700, color: '#1e293b', marginBottom: '8px' }}>
              Split {splitDialogTitle}
            </div>
            <div style={{ fontSize: '13px', color: '#475569', marginBottom: '12px' }}>
              Pick a time strictly between {splitDialogStart} and {splitDialogEnd}.
              A continuation row is inserted for the selected period, inheriting {splitDialogTitle}'s bottle and Job ID — no new job is created.
              Both Production Timeline and Packing Timeline are split together.
              The next hour stays blank unless you extend the job into it with +.
            </div>
            <input
              type="time"
              value={splitValue}
              onChange={(e) => { setSplitValue(e.target.value); setSplitError(''); }}
              style={{
                width: '100%', padding: '7px 10px', fontSize: '13px', color: '#1e293b',
                backgroundColor: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '6px',
                outline: 'none', boxSizing: 'border-box',
              }}
            />
            {splitError && (
              <div style={{ marginTop: '8px', fontSize: '12px', color: '#b91c1c' }}>{splitError}</div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '18px' }}>
              <button
                onClick={confirmSplit}
                style={{
                  padding: '7px 18px', fontSize: '13px', fontWeight: 600,
                  color: '#ffffff', backgroundColor: '#2563eb',
                  border: 'none', borderRadius: '6px',
                  cursor: 'pointer',
                }}
              >
                Split
              </button>
              <button
                onClick={closeSplitDialog}
                style={{
                  padding: '7px 18px', fontSize: '13px', fontWeight: 500,
                  color: '#475569', backgroundColor: '#ffffff',
                  border: '1px solid #cbd5e1', borderRadius: '6px',
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <Toaster position="bottom-right" richColors />
    </div>
  );
};
