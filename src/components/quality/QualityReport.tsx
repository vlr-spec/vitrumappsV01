/**
 * QualityReport.tsx — Daily Production Performance Report (frontend only).
 *
 * Every figure in this report is calculated inside this file from the HPR /
 * Quality hourly records the application already fetches through the existing
 * qualityRepository (GET /api/production/quality/daily/). No new database
 * table, and no change to the Quality Module, production calculations, shift
 * logic or job logic — this is a read-only representation of existing data.
 *
 * The report takes the selected date as a prop from the Quality Module's Hourly
 * Production Monitor controls; it owns no date state and renders no date
 * buttons of its own.
 *
 * The job-wise production summary rendered below the report adds ONE extra
 * READ-ONLY call (GET /api/production/quality/daily/jobs/?date=) over the same
 * hpr tables the Quality Module already writes. It creates no table, changes no
 * existing endpoint and, whenever it is unavailable, falls back to rows derived
 * from the same hourly records the report above already loaded.
 *
 * Its seven packaging columns are a read-only grouping of that same selected
 * date's hourly records by machine + Job ID + bottle and by
 * (pack type, pack size): cartons and packSize × cartons are summed for each
 * line and stacked in aligned rows. The Overall Pack Type / Overall Cartons /
 * Overall Total columns repeat that grouping cumulatively from each job's
 * true start date, folding in earlier days fetched through the SAME
 * qualityRepository.load() endpoint (cached per component session). No new
 * endpoint, schema or production/efficiency calculation changes.
 *
 * Print and Refresh are read-only affordances on top of the same data: Print
 * sends only this report to the printer, Refresh re-reads the same date through
 * the same qualityRepository call. Neither touches the report's calculations,
 * the Quality Module, the API or the database. The Shift Wise Cartons WH-F-08
 * card additionally has its own isolated Print and Excel Export actions, both
 * built from the same already-loaded rows and the same WH-F-08 report header.
 *
 * The Shift-Wise Efficiency Report
 rendered above the Daily
 * table is another read-only view of those SAME hourly records: actual bottle
 * production, an independent efficiency per machine and shift, and each
 * machine's overall day efficiency, calculated in this file only — no extra
 * API call and no schema or backend change.
 */
import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { useERP } from '../../context/ERPContext';
import { planningRepository } from '../../services/planningRepository';
import {
  qualityRepository,
  getQualityClientId,
  QualityDayHourly,
  QualityHourlyEntry,
  QualityJobRow,
  QualityDailyRealtimeEvent,
  hasMeaningfulData,
} from '../../services/qualityRepository';
import { getGobCountFromDB, calculateTheoreticalBottles } from '../../utils/calculations';
import {
  buildLayerOutTimeline,
  buildProductionTimeline,
  layerOutInputsFromSavedPeriods,
  LayerOutSlot,
  ProductionTimeSlot,
} from '../../utils/layerOutTimeline';

// ─── Hourly HPR slots — mirrors the Quality Module's 24-slot shift mapping ──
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

const MACHINE_NOS = [1, 2, 3, 4];

// Fixed report identity used by the WH-F-08 form, its print layout and its
// Excel export. These are display constants only — no production calculation.
const WH_F08_COMPANY = 'VITRUM GLASS';

/** Last hourly key of each shift — the production-time boundary after it. */
const SHIFT_END_KEYS = [1, 2, 3].map((shiftId) => {
  const slots = PRODUCTION_TIMES.filter((pt) => pt.shift_id === shiftId);
  return slots[slots.length - 1].time;
});

interface ProductionShiftWindow {
  startMinutes: number;
  endMinutes: number;
}

/**
 * Production-time windows of the three shifts. The Production Timeline is
 * continuous across Lehr Out boundaries and midnight, so a bottle's target
 * minutes must be clipped against these windows instead of the Packing
 * Timeline labels: the shift-ending row absorbs the Lehr Out difference and a
 * carry-in row belongs to the previous day's third shift. Without this clip,
 * Shift-II minutes can leak into Shift-I's target denominator.
 */
const buildProductionShiftWindows = (
  productionSlots: Record<string, ProductionTimeSlot>
): ProductionShiftWindow[] => {
  const firstKey = PRODUCTION_TIMES[0]?.time ?? '';
  let cursor = productionSlots[firstKey]?.startMinutes ?? 0;
  return SHIFT_END_KEYS.map((key) => {
    const slot = productionSlots[key];
    const end = slot && Number.isFinite(slot.endMinutes) && slot.endMinutes > cursor
      ? slot.endMinutes
      : cursor + 480;
    const window = { startMinutes: cursor, endMinutes: end };
    cursor = end;
    return window;
  });
};

/**
 * Actual production minutes of one slot inside one shift. Falls back to the
 * Packing Timeline duration only when the Production Timeline is unavailable;
 * a real (zero-width) overlap is never replaced with the fallback.
 */
const productionMinutesForShift = (
  productionSlot: ProductionTimeSlot | undefined,
  window: ProductionShiftWindow,
  fallbackHours: number
): number => {
  const fallback = Number.isFinite(fallbackHours) && fallbackHours > 0 ? fallbackHours * 60 : 0;
  if (
    !productionSlot ||
    !Number.isFinite(productionSlot.startMinutes) ||
    !Number.isFinite(productionSlot.endMinutes) ||
    productionSlot.endMinutes <= productionSlot.startMinutes ||
    !Number.isFinite(window.startMinutes) ||
    !Number.isFinite(window.endMinutes) ||
    window.endMinutes <= window.startMinutes
  ) return fallback;

  const overlap = Math.min(productionSlot.endMinutes, window.endMinutes)
    - Math.max(productionSlot.startMinutes, window.startMinutes);
  return overlap > 0 ? overlap : 0;
};

/** Stable empty day — used while the selected date's window is not loaded yet. */
const EMPTY_DAY: QualityDayHourly = {};

const C = {
  border: '#e2e8f0',
  headerBg: '#f8fafc',
  headerText: '#1e293b',
  textMain: '#1e293b',
  textMuted: '#64748b',
  white: '#ffffff',
};

/**
 * Row background per machine — Daily Production Performance Report body rows.
 * All machines use white; total rows keep their own highlighting below.
 */
const MACHINE_ROW_BG: Record<number, string> = {
  1: '#ffffff',
  2: '#ffffff',
  3: '#ffffff',
  4: '#ffffff',
};

// ─── Helpers ───────────────────────────────────────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toDisplay = (d: Date) => `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;

const parseNum = (v?: string | null): number => {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

/**
 * Bottles of one packaging group (TYPE 1, TYPE 2, or TYPE 3). null means the
 * group was never filled in; an empty/null pack size or carton count
 * contributes 0 when the other field of the group is present. This mirrors the
 * Quality Monitor's "Bottles in Nos." cell, where Pack Type 2 and Pack Type 3
 * are added to Pack Type 1 rather than omitted.
 */
const packagingBottles = (
  packSizeRaw?: string | null,
  cartonsRaw?: string | null
): number | null => {
  if (packSizeRaw === undefined && cartonsRaw === undefined) return null;
  const cartons = parseInt(cartonsRaw ?? '', 10);
  if (Number.isFinite(cartons) && cartons === 0) return 0;
  const packSize = parseInt(packSizeRaw ?? '', 10);
  if (Number.isFinite(packSize) && packSize > 0 && Number.isFinite(cartons) && cartons >= 0) {
    return packSize * cartons;
  }
  return null;
};

/**
 * Actual production of one hourly HPR record, in bottles — the same
 * "Bottles in Nos." value the Quality Module shows:
 *
 *   total bottles = (packing_size × cartons) + (packing_size_2 × cartons_2)
 *                 + (packing_size_3 × cartons_3)
 *
 * with missing/empty Pack Type 2/3 fields treated as 0. The stored
 * bottles_in_nos column is used only when no packaging group has a
 * usable entry (legacy rows). Both the Machine Wise report and the
 * Shift Efficiency % table use this one helper, so their actual production
 * and every efficiency derived from it stay in sync without overrides.
 */
const hourlyUnits = (e?: QualityHourlyEntry | null): number => {
  if (!e) return 0;
  const type1 = packagingBottles(e.packing_size, e.cartons);
  const type2 = packagingBottles(e.packing_size_2, e.cartons_2);
  const type3 = packagingBottles(e.packing_size_3, e.cartons_3);
  if (type1 !== null || type2 !== null || type3 !== null) {
    return (type1 ?? 0) + (type2 ?? 0) + (type3 ?? 0);
  }
  const stored = parseInt(e.bottles_in_nos ?? '', 10);
  return Number.isFinite(stored) && stored > 0 ? stored : 0;
};

/**
 * ACTUAL produced bottles of one entry for the Job-wise Production Summary —
 * mirrors the backend's _entry_units(): the stored combined "Bottles in Nos."
 * (TYPE 1 + TYPE 2 + TYPE 3), falling back to the same combined pack-size ×
 * cartons calculation. Never the packed-carton quantity. Used by the local
 * fallback when the jobs endpoint is unavailable, so it stays consistent with
 * the endpoint.
 */
const jobEntryUnits = (e?: QualityHourlyEntry | null): number => {
  const stored = parseInt(e?.bottles_in_nos ?? '', 10);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return hourlyUnits(e);
};

/**
 * Efficiency % of one hourly production segment — production-UNITS based only.
 *
 *   Efficiency % = (Segment Actual Production Units / Segment Expected Units) × 100
 *
 * "Expected Production Units" is the As-Per-Speed theoretical quantity
 * (Speed/min × 60 × Machine Gob × Duration/Hours). Weight, draw and weight
 * efficiency are never used here. Returns null when expected units are zero,
 * missing or non-finite so callers omit the segment. The exact calculated
 * value is returned — actual production can exceed the rated speed, so values
 * above 100% display uncapped, like the Quality grid.
 */
const calcUnitEfficiency = (actualUnits: number, expectedUnits: number): number | null => {
  const actual = Number(actualUnits);
  const expected = Number(expectedUnits);
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || expected <= 0) return null;
  const efficiency = (actual / expected) * 100;
  return Number.isFinite(efficiency) ? efficiency : null;
};

/**
 * Efficiency of a Machine Total summary row — always the direct ratio of its
 * own aggregated actual units to its own aggregated As-Per-Speed units
 * (shift columns use that shift's two totals). No target means 0%, never an
 * average of the underlying hourly/job percentages.
 */
const summaryEfficiency = (actualUnits: number, targetUnits: number): number =>
  targetUnits > 0 ? (actualUnits / targetUnits) * 100 : 0;

/**
 * Weight Efficiency % — draw based only.
 *
 *   Weight Efficiency % = (Actual Total Draw / Total Draw as per Speed) × 100
 *
 * Kept as a dedicated function so the existing unit-based efficiency
 * calculations (calcUnitEfficiency and every caller) stay untouched.
 * Returns null when the as-per-speed draw is zero, missing or non-finite so
 * callers render '—' instead of dividing by zero, and shows the exact
 * calculated percentage like the Quality grid — no cap at 100%.
 */
const calcWeightEfficiency = (actualDraw: number, asPerSpeedDraw: number): number | null => {
  const actual = Number(actualDraw);
  const expected = Number(asPerSpeedDraw);
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || expected <= 0) return null;
  const efficiency = (actual / expected) * 100;
  return Number.isFinite(efficiency) ? efficiency : null;
};

/**
 * Applicable weight of one hourly record — stored weight_avg when present,
 * otherwise the same F/M/R average the Quality Module computes from the
 * machine's gob type.
 */
const hourlyWeight = (e: QualityHourlyEntry | undefined, gobCount: number): number | null => {
  if (!e) return null;
  const avg = parseFloat(e.weight_avg);
  if (Number.isFinite(avg) && avg > 0) return avg;
  const rear = parseFloat(e.weight_rear);
  const vals = [parseFloat(e.weight_front), rear];
  if (gobCount === 3) vals.splice(1, 0, parseFloat(e.weight_middle));
  const valid = vals.filter((v) => Number.isFinite(v) && v > 0);
  if (!valid.length) return null;
  return valid.reduce((s, v) => s + v, 0) / valid.length;
};

/** Machine gob count — same source the existing production formula uses. */
const machineGob = (
  machineNo: number,
  machines: { code: string; gobCount: number }[]
): number => {
  const code = `MAC-${String(machineNo).padStart(2, '0')}`;
  const fromErp = machines.find((m) => m.code === code)?.gobCount;
  if (fromErp && fromErp > 0) return fromErp;
  return getGobCountFromDB(machineNo);
};

// ─── Print isolation ────────────────────────────────────────────────────────
/**
 * Marker attribute that takes everything except the report off the printed
 * page. Elements are only marked — never restyled or removed from the DOM — so
 * dropping the attribute again restores the page exactly as it was.
 */
const PRINT_HIDDEN_ATTR = 'data-dppr-print-hidden';

/**
 * Marks every element that is neither the report nor one of its ancestors, so
 * the printed output is the report alone: no navigation, no shift cards, no
 * Hourly Production Monitor grid, no buttons and no other module content.
 *
 * The walk goes all the way up to `body` and hides each level's siblings, which
 * keeps the report in normal flow at the top of the page instead of relying on
 * absolute positioning (an ancestor's `overflow` or transform would clip it).
 * `visibility` tricks are avoided for the same reason — they leave the rest of
 * the page's layout occupying space and push the report onto a later page.
 */
const isolateReportForPrint = (area: HTMLElement): HTMLElement[] => {
  const hidden: HTMLElement[] = [];
  let node: HTMLElement | null = area;
  while (node && node !== document.body) {
    const parent: HTMLElement | null = node.parentElement;
    if (!parent) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      // A <style> element renders no content, and hiding it can disable the
      // print rules it carries in some browsers — leave stylesheets alone.
      if (sibling instanceof HTMLStyleElement) continue;
      if (sibling.hasAttribute(PRINT_HIDDEN_ATTR)) continue;
      sibling.setAttribute(PRINT_HIDDEN_ATTR, '');
      hidden.push(sibling);
    }
    node = parent;
  }
  return hidden;
};

/** Undoes isolateReportForPrint — used after the print dialog closes. */
const releaseReportForPrint = (hidden: HTMLElement[]): void => {
  for (const el of hidden) el.removeAttribute(PRINT_HIDDEN_ATTR);
};

// ─── Machine + bottle/job runs ──────────────────────────────────────────────
const entryBottle = (e: QualityHourlyEntry | undefined): string => String(e?.bottle_id ?? '').trim();
const entryJob = (e: QualityHourlyEntry | undefined): string => String(e?.job_id ?? '').trim();

// ─── Manual-split time segments ──────────────────────────────────────────
// Split rows live under minute-granularity labels (e.g. "2:30 PM") and are
// separate time segments of the hour they divide — never extra production
// time. Durations come from production-timeline ordering over the full display
// key set (all 24 hourly labels plus the splits actually present), so one
// split hour's segments always sum to exactly 1 hour. With no splits every
// duration is 1 and every figure below is bit-identical to before. The split
// group id itself is grouping/history only and is never read here.
const parseReportLabelToMinutes = (label: string): number | null => {
  const m = /^\s*(\d{1,2}):(\d{2})\s*([AaPp][Mm])\s*$/.exec(label);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const mins = parseInt(m[2], 10);
  const ap = m[3].toUpperCase();
  if (h < 1 || h > 12 || mins < 0 || mins > 59) return null;
  if (ap === 'AM') {
    if (h === 12) h = 0;
  } else if (h !== 12) {
    h += 12;
  }
  return h * 60 + mins;
};

/** Minutes since the 9 AM production-day start (9 AM = 0 … 8:59 AM next day). */
const toReportTimelineMinutes = (label: string): number | null => {
  const mins = parseReportLabelToMinutes(label);
  if (mins === null) return null;
  const nineAM = 9 * 60;
  return mins < nineAM ? mins + 24 * 60 - nineAM : mins - nineAM;
};

/** All keys in production-timeline order: the 24 hourly labels plus any split labels present. */
const getReportOrderedKeys = (byTime: Record<string, QualityHourlyEntry | undefined>): string[] => {
  const keys = new Set<string>(PRODUCTION_TIMES.map((pt) => pt.time));
  for (const k of Object.keys(byTime ?? {})) keys.add(k);
  const list = [...keys];
  list.sort((a, b) => {
    const ta = toReportTimelineMinutes(a);
    const tb = toReportTimelineMinutes(b);
    if (ta === null && tb === null) return a.localeCompare(b);
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta - tb;
  });
  return list;
};

/**
 * Actual production duration in hours of one key: (own − previous) / 60, else 1.
 * Uses actual period_start/period_end when present, otherwise the ordering-derived
 * position. Supports split entries of any duration without missing or double-counting.
 */
const durationHoursForReportKey = (
  orderedKeys: string[],
  key: string,
  slots?: Record<string, { startMinutes: number; endMinutes: number }>
): number => {
  const idx = orderedKeys.indexOf(key);
  if (idx <= 0) {
    if (slots && key in slots) {
      const s = slots[key];
      if (s && s.endMinutes !== null && s.endMinutes !== undefined && s.startMinutes !== null && s.startMinutes !== undefined) {
        return (s.endMinutes - s.startMinutes) / 60 || 1;
      }
    }
    return 1;
  }
  const tPrev = toReportTimelineMinutes(orderedKeys[idx - 1]);
  const tOwn = toReportTimelineMinutes(key);
  if (tPrev === null || tOwn === null) return 1;
  const diff = tOwn - tPrev;
  if (diff <= 0 || diff > 12 * 60) return 1;
  return diff / 60;
};

/** Shift of one key: hourly slots keep their own; splits inherit their parent hour's shift. */
const shiftIdForReportKey = (key: string): number => {
  const direct = PRODUCTION_TIMES.find((pt) => pt.time === key);
  if (direct) return direct.shift_id;
  const tOwn = toReportTimelineMinutes(key);
  let shiftId = 1;
  for (const pt of PRODUCTION_TIMES) {
    const tPt = toReportTimelineMinutes(pt.time);
    if (tPt !== null && tOwn !== null && tPt <= tOwn) shiftId = pt.shift_id;
    else break;
  }
  return shiftId;
};

interface HourPoint {
  slot: { time: string; shift_id: number };
  entry: QualityHourlyEntry;
  /** Actual production duration in hours (1 for hourly rows, fractional for split segments). */
  durationHours: number;
}

/** Timeline slot for one report key: actual start/end in production-day minutes. */
interface TimelineSlot {
  startMinutes: number;
  endMinutes: number;
}

/** One continuous machine + bottle/job/speed period inside a single production date. */
interface JobRun {
  machineNo: number;
  runIndex: number;
  bottleId: string;
  jobId: string;
  runKey: string;
  points: HourPoint[];
}

/**
 * Identity key of the bottle each hourly record is running, in window order.
 *
 * The bottle is the identity of a run: the backend's canonical `job_id` is
 * one job per contiguous same-bottle run, so a bottle change is always a job
 * change. The job id alone must never split a row — partial (auto-)saves mint
 * a fresh job id for a single touched hour while the rest of the same-bottle
 * run keeps the old one, which would cut one bottle into several rows with
 * quantities from different periods of the day.
 *
 * Speed is the second half of the identity: a speed change starts a new run
 * even when the bottle/job is unchanged, because expected production is
 * speed × gob × duration per period. Without this, two periods at different
 * speeds collapse into one row whose speed is a blended average and whose
 * expected/actual totals belong to different reference lines (e.g. Machine 2
 * on 09/10/2026 ran 100 ML BRUT at 132 and at 119: merging yields speed
 * 124.1 with expected 317,640 instead of the reference's 119.0 / 185,640
 * plus a separate 132-speed line). Records with no usable speed carry no
 * speed identity and join the adjacent run via the same gap-closing passes,
 * so they can never split an otherwise continuous run.
 *
 * One gap is closed so the split reflects real production and never a
 * half-filled cell: a record with production but no bottle belongs to the run
 * it physically sits in (previous run, or the next one when it comes first),
 * so filling the bottle in later does not break a machine row in two.
 */
const runKeysFor = (points: HourPoint[]): string[] => {
  // Bottle half of the identity, with the long-standing gap-closing passes so
  // a record with production but no bottle joins the run it sits in.
  const bottles = points.map((p) => {
    const bottle = entryBottle(p.entry);
    return bottle ? `b:${bottle}` : '';
  });
  let inherited = '';
  for (let i = 0; i < bottles.length; i++) {
    if (bottles[i]) inherited = bottles[i];
    else bottles[i] = inherited;
  }
  inherited = '';
  for (let i = bottles.length - 1; i >= 0; i--) {
    if (bottles[i]) inherited = bottles[i];
    else bottles[i] = inherited;
  }
  // Speed half of the identity (parsed number, so "132" and "132.00" are the
  // same period). Gap-closed identically so a record without a usable speed
  // never splits an otherwise continuous run.
  const speeds = points.map((p) => {
    const speed = parseNum(p.entry.speed_per_min);
    return speed > 0 ? `s:${speed}` : '';
  });
  inherited = '';
  for (let i = 0; i < speeds.length; i++) {
    if (speeds[i]) inherited = speeds[i];
    else speeds[i] = inherited;
  }
  inherited = '';
  for (let i = speeds.length - 1; i >= 0; i--) {
    if (speeds[i]) inherited = speeds[i];
    else speeds[i] = inherited;
  }
  return points.map((_, i) => `${bottles[i]}|${speeds[i]}`);
};

/**
 * Builds one machine's report segments from the selected date, in the exact
 * implementation order the report requires:
 *
 *   1. FILTER to the selected 24-hour reporting window first — only the 24
 *      canonical HRP slot labels of this report date plus any manual-split
 *      segment labels actually stored for it are read; records under any other
 *      time label, and every previous/future-day record the backend
 *      never returns for this `production_date`, are not part of the sequence
 *      at all. Split segments are separate time segments of the hour they
 *      divide (their durations sum to exactly that hour), so daily/monthly
 *      totals stay consistent and no production is ever duplicated.
 *   2. DETECT bottle/job/speed changes across those window records only.
 *   3. CREATE one run per continuous bottle/speed segment (empty hours never break
 *      a run because they are not part of the sequence).
 *
 * Nothing about bottles or machines is hard-coded; every row comes from the
 * actual hourly records of the selected window — never from a machine's full
 * job history.
 */
const splitMachineRuns = (
  machineNo: number,
  byTime: Record<string, QualityHourlyEntry>,
  timelineSlots?: Record<string, TimelineSlot>
): JobRun[] => {
  const ordered = getReportOrderedKeys(byTime);
  const points: HourPoint[] = [];
  for (const key of ordered) {
    const entry = byTime[key];
    if (!hasMeaningfulData(entry)) continue;
    points.push({
      slot: { time: key, shift_id: shiftIdForReportKey(key) },
      entry: entry as QualityHourlyEntry,
      durationHours: durationHoursForReportKey(ordered, key, timelineSlots),
    });
  }

  // No records at all for this machine: keep the machine on the report with a
  // single empty row, exactly as before the job split existed.
  if (points.length === 0) {
    return [{ machineNo, runIndex: 0, bottleId: '', jobId: '', runKey: '', points: [] }];
  }

  const keys = runKeysFor(points);
  const runs: JobRun[] = [];
  let currentKey: string | null = null;
  for (let i = 0; i < points.length; i++) {
    if (runs.length === 0 || keys[i] !== currentKey) {
      currentKey = keys[i];
      // The run's extent, needed before looking up its bottle: the first record
      // of a run may itself be the unlabelled one that only inherited this run's
      // key, and the search for the bottle must never cross into the next run.
      let end = i;
      while (end < points.length && keys[end] === currentKey) end++;
      let bottleId = '';
      let jobId = '';
      for (let j = i; j < end && !bottleId; j++) {
        bottleId = entryBottle(points[j].entry);
        if (bottleId) jobId = entryJob(points[j].entry);
      }
      runs.push({
        machineNo,
        runIndex: runs.length,
        bottleId,
        jobId,
        runKey: keys[i],
        points: points.slice(i, end),
      });
      i = end - 1;
    }
  }
  return runs;
};

const fmtUnits = (n: number) => Math.round(n).toLocaleString('en-US');
const fmt1 = (n: number) => n.toFixed(1);
const fmt3 = (n: number) => n.toFixed(3);
const fmtEff = (n: number | null) => (n === null ? '—' : n.toFixed(1));

// ─── Job-wise table helpers ───────────────────────────────────────────────

/** DD/MM/YYYY — the Date of Starting format of the job-wise table. */
const fmtDateSlash = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;

/** "hh:mm AM/PM" — the Time of Starting format of the job-wise table. */
const fmtTime12 = (d: Date): string => {
  const h = d.getHours();
  const suffix = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 || 12;
  return `${h12}:${pad(d.getMinutes())} ${suffix}`;
};

/**
 * Start value of an hourly slot for DISPLAY: the production date (the report
 * date the slot is stored under) + the slot's clock time. A 1:00 AM start is
 * therefore dated with the production day it belongs to — 9:00 AM to 11:59 PM
 * on the calendar date itself, 12:00 AM to 8:59 AM on the previous production
 * date's grid — never the next calendar day.
 */
const parseSlotDate = (dateKey: string, timeLabel: string): Date | null => {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(timeLabel ?? '').trim());
  if (!m) return null;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  const [y, mo, d] = dateKey.split('-').map(Number);
  if (!y || !mo || !d) return null;
  return new Date(y, mo - 1, d, h, parseInt(m[2], 10), 0, 0);
};

/**
 * Overnight-aware ORDERING key: a production day runs 9:00 AM → 8:59 AM of the
 * next calendar day, so the 12:00 AM – 8:59 AM slots physically come AFTER the
 * same production date's evening slots. Only row order uses this value — the
 * Date of Starting column always shows the un-shifted production date.
 */
const overnightShift = (d: Date): Date => {
  if (d.getHours() >= 9) return d;
  const shifted = new Date(d.getTime());
  shifted.setDate(shifted.getDate() + 1);
  return shifted;
};

interface MachineReportRow {
  machineNo: number;
  /** One continuous machine + bottle/job period of the selected date. */
  rowKey: string;
  bottleName: string;
  /** Packing name mapped to the row's configured/parent bottle (read-only). */
  packingName: string;
  weight: number;
  speed: number;
  /** Actual runtime of this job segment in minutes. */
  runtimeMinutes: number;
  asPerSpeedUnits: number;
  asPerSpeedDraw: number;
  shiftUnits: number[];
  actualUnits: number;
  actualDraw: number;
  shiftEff: (number | null)[];
  overallEff: number | null;
  /** As-Per-Speed target units of each shift, used as the efficiency denominator. */
  shiftAsPerSpeedUnits: number[];
}

/** One machine + Job ID before name/format resolution — shared by the job
 *  endpoint rows and the hourly-records fallback. */
interface JobSourceRow {
  machineNo: number;
  jobId: string;
  bottleId: string;
  /** Production date + start clock time (what Date/Time of Starting show). */
  startDate: Date;
  /** Overnight-aware timeline value used only for row ordering. */
  startSort: Date;
  units: number;
  /** All hourly remarks of this machine + Job ID, numbered in timeline order. */
  remark: string;
}

/** One rendered row of the job-wise production summary table. */
interface JobWiseRow {
  key: string;
  machineNo: number;
  /** Bottle id of this (machine, job, bottle) summary row. */
  bottleId: string;
  itemName: string;
  /** Packing name mapped to the row's configured/parent bottle (read-only). */
  packingName: string;
  /** Bucket sort order within a job: 0 = normal, 1 = (no name), 2 = (sample). */
  bucketOrder?: 0 | 1 | 2;
  dateText: string;
  timeText: string;
  startSort: Date;
  /** Production to Date: Overall Total, or raw units when no carton lines exist. */
  units: number;
  /** `(machineNo, jobId, bottleId)` identity. */
  packKey: string;
  /** ISO calendar date of the job's true start. */
  startKey: string;
  /** Stacked (pack type, pack size) breakdown for the selected date. */
  todayBreakdown: JobPackLine[];
  /** Cumulative (pack type, pack size) breakdown for [startKey, dateKey]. */
  overallBreakdown: JobPackLine[];
  /** Selected-date remarks for this job, numbered. */
  remark: string;
}

/** Whether an hourly entry is marked with the `without name` (`without_name` / `no_name_export`) flag. */
const isNoNameExportEntry = (e?: QualityHourlyEntry | null): boolean => {
  const raw: unknown = e?.without_name ?? e?.no_name_export;
  return raw === true || raw === 1 || raw === 'true';
};

/** Whether an hourly entry's Type 3 packaging is marked as `sample`. */
const isSampleEntry = (e?: QualityHourlyEntry | null): boolean => {
  const raw: unknown = e?.sample;
  return raw === true || raw === 1 || raw === 'true';
};

/**
 * Fallback source for the job-wise table when the job endpoint is
 * unavailable: groups this date's hourly records into consecutive Job IDs —
 * one row per job, never one per hour — with the job's first record as its
 * start inside the production day, and that Job ID's actual bottles as its
 * production. Cross-day starts/sums need the endpoint; everything else stays
 * correct. Records without a Job ID belong to no job row, exactly as on the
 * backend.
 */
const deriveJobSourcesFromDay = (dayHourly: QualityDayHourly, dateKey: string): JobSourceRow[] => {
  const out: JobSourceRow[] = [];
  for (const machineNo of MACHINE_NOS) {
    const byTime = dayHourly[String(machineNo)] ?? {};
    // Window order (9:00 AM → 8:00 AM) is the physical order of the day,
    // including manual-split segments as separate time segments.
    const ordered = getReportOrderedKeys(byTime);
    const points: HourPoint[] = [];
    for (const key of ordered) {
      const entry = byTime[key];
      if (!hasMeaningfulData(entry)) continue;
      if (!entryJob(entry)) continue;
      points.push({
        slot: { time: key, shift_id: shiftIdForReportKey(key) },
        entry: entry as QualityHourlyEntry,
        durationHours: durationHoursForReportKey(ordered, key),
      });
    }

    let i = 0;
    while (i < points.length) {
      const jobId = entryJob(points[i].entry);
      let bottleId = '';
      let units = 0;
      let end = i;
      while (end < points.length && entryJob(points[end].entry) === jobId) {
        if (!bottleId) bottleId = entryBottle(points[end].entry);
        units += jobEntryUnits(points[end].entry);
        end++;
      }
      const startDate = parseSlotDate(dateKey, points[i].slot.time);
      // Zero actual production on the date is never a summary row — the job
      // must have produced to be listed, exactly as on the backend.
      if (startDate && units > 0) {
        // Aggregate hourly remarks for this job segment (fallback path)
        const remarks: string[] = [];
        const seen = new Set<string>();
        for (let j = i; j < end; j++) {
          const re = points[j].entry.remarks;
          if (re && typeof re === 'string') {
            const t = re.trim();
            if (t && !seen.has(t)) {
              seen.add(t);
              remarks.push(t);
            }
          }
        }
        out.push({
          machineNo,
          jobId,
          bottleId,
          startDate,
          startSort: overnightShift(startDate),
          units,
          remark: remarks.length ? remarks.map((t, idx) => `${idx + 1}. ${t}`).join('\n') : '',
        });
      }
      i = end;
    }
  }
  return out;
};

/**
 * Exact start time of each job segment on the loaded date — the start of the
 * FIRST production entry associated with that machine + Job ID + bottle.
 *
 * An hourly row covers the production period ENDING at its own label, so a
 * row's production actually begins at the previous displayed row's time — the
 * same start the Quality Table's Time column shows for that row. When a manual
 * split carved a minute boundary (e.g. a "12:35 PM" segment), the first row
 * after that boundary begins at exactly 12:35 PM — never a rounded hour and
 * never a default shift start. Taking the earliest entry of a segment in
 * production-timeline order therefore yields its actual start, and it stays
 * correct when a job starts midway through an hourly interval or when a new
 * bottle/job is selected mid-interval.
 *
 * Keyed by `${machineNo}|${jobId}|${bottleId}` — the job ID and machine are
 * always part of the key (one bottle can run in several jobs), and the bottle
 * separates the segments of ONE job id that ran two bottles on the date, so
 * the second bottle can never inherit the first bottle's start. Records without
 * a Job ID belong to no job and are ignored, exactly as in the report's own job
 * grouping. The day's very first row has no earlier period, so its own label is
 * used.
 */
const jobStartLabels = (dayHourly: QualityDayHourly): Map<string, string> => {
  const out = new Map<string, string>();
  for (const machineNo of MACHINE_NOS) {
    const byTime = dayHourly[String(machineNo)] ?? {};
    const ordered = getReportOrderedKeys(byTime);
    for (let i = 0; i < ordered.length; i++) {
      const entry = byTime[ordered[i]];
      if (!entry) continue;
      if (!hasMeaningfulData(entry)) continue;
      const jobId = entryJob(entry);
      if (!jobId) continue;
      const mapKey = `${machineNo}|${jobId}|${entryBottle(entry)}`;
      if (out.has(mapKey)) continue;
      // Use the actual period_start from the entry if present (has minute granularity,
      // e.g. "9:17 AM", "12:38 PM"), otherwise fall back to the timeline label for
      // gap-closing when the entry has no stored period_start.
      const periodStart = (entry.period_start ?? '').trim();
      out.set(mapKey, periodStart || (i > 0 ? ordered[i - 1] : ordered[i]));
    }
  }
  return out;
};

/** One aligned line of the job-wise packaging cells — a (pack type, pack size) combination. */
interface JobPackLine {
  packType: string;
  packSize: number;
  cartons: number;
  /** packSize × cartons, summed across every entry of this line. */
  totalBottles: number;
}

/** One active job identity on the selected production date. */
interface JobWiseJobCandidate {
  key: string;
  machineNo: number;
  jobId: string;
  bottleId: string;
  /** ISO calendar date of the job's true start, clamped to `dateKey`. */
  startKey: string;
  /** Timezone-free start stamp used for Date of Starting display only. */
  startDate: Date;
}

/** Parse the backend's `YYYY-MM-DD[T HH:mm...]` stamp without timezone shifting. */
const parseJobStartStamp = (raw: string | null | undefined): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/.exec(
    String(raw ?? '').trim()
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] ? Number(match[4]) : 0;
  const minute = match[5] ? Number(match[5]) : 0;
  const parsed = new Date(year, month - 1, day, hour, minute);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) return null;
  return parsed;
};

/** ISO dates from startKey to endKey inclusive (calendar dates only). */
const isoDatesInRange = (startKey: string, endKey: string): string[] => {
  const [sy, sm, sd] = startKey.split('-').map(Number);
  const [ey, em, ed] = endKey.split('-').map(Number);
  const start = new Date(sy, sm - 1, sd);
  const end = new Date(ey, em - 1, ed);
  if (
    ![sy, sm, sd, ey, em, ed].every(Number.isFinite) ||
    Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end
  ) return [];
  const out: string[] = [];
  const cursor = new Date(start.getTime());
  while (cursor <= end) {
    out.push(toIso(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
};

/** Start label of a slot: its stored period_start, otherwise the previous slot boundary. */
const jobSlotStartLabel = (
  ordered: string[],
  orderedIndex: number,
  entry: QualityHourlyEntry
): string => {
  const periodStart = (entry.period_start ?? '').trim();
  if (periodStart) return periodStart;
  return orderedIndex > 0 ? ordered[orderedIndex - 1] : ordered[orderedIndex];
};

/**
 * Active `(machineNo, jobId, bottleId)` jobs with a meaningful row on dateKey.
 * This is the only source of which jobs are shown: job_id defines membership,
 * with no changeover-time or bottle-run guessing.
 */
const activeJobTriplesOnDay = (
  dayHourly: QualityDayHourly
): Map<string, { machineNo: number; jobId: string; bottleId: string }> => {
  const active = new Map<string, { machineNo: number; jobId: string; bottleId: string }>();
  for (const machineNo of MACHINE_NOS) {
    const byTime = dayHourly[String(machineNo)] ?? {};
    for (const key of getReportOrderedKeys(byTime)) {
      const entry = byTime[key];
      if (!entry || !hasMeaningfulData(entry)) continue;
      const jobId = entryJob(entry);
      const bottleId = entryBottle(entry);
      if (!jobId || !bottleId) continue;
      const mapKey = `${machineNo}|${jobId}|${bottleId}`;
      if (!active.has(mapKey)) active.set(mapKey, { machineNo, jobId, bottleId });
    }
  }
  return active;
};

/**
 * Job-wise candidates: API rows filtered to triples active on dateKey, with
 * a dayHourly-derived fallback when the job endpoint has no usable row.
 */
const buildJobWiseCandidates = (
  dateKey: string,
  dayHourly: QualityDayHourly,
  jobRows: QualityJobRow[],
  jobRowsOk: boolean
): JobWiseJobCandidate[] => {
  const active = activeJobTriplesOnDay(dayHourly);
  if (active.size === 0) return [];

  const labels = jobStartLabels(dayHourly);
  const fallbackStart = (key: string): Date =>
    parseSlotDate(dateKey, labels.get(key) ?? '') ?? new Date(`${dateKey}T00:00:00`);

  const makeCandidate = (
    key: string,
    machineNo: number,
    jobId: string,
    bottleId: string,
    rawStart: string | null | undefined
  ): JobWiseJobCandidate => {
    const parsed = parseJobStartStamp(rawStart);
    let startDate = parsed ?? fallbackStart(key);
    let startKey = toIso(startDate);
    // A malformed future start must never pull entries beyond the report date.
    if (startKey > dateKey) {
      startKey = dateKey;
      startDate = new Date(`${dateKey}T00:00:00`);
    }
    return { key, machineNo, jobId, bottleId, startKey, startDate };
  };

  if (jobRowsOk) {
    const fromApi = new Map<string, JobWiseJobCandidate>();
    for (const row of jobRows) {
      const machineNo = Number(row.machine_no);
      const jobId = String(row.job_id ?? '').trim();
      const bottleId = String(row.bottle_id ?? '').trim();
      if (!jobId || !bottleId) continue;
      const key = `${machineNo}|${jobId}|${bottleId}`;
      if (!active.has(key)) continue;
      fromApi.set(key, makeCandidate(key, machineNo, jobId, bottleId, row.job_start_time));
    }
    if (fromApi.size > 0) return [...fromApi.values()];
  }

  return [...active.entries()].map(([key, job]) =>
    makeCandidate(key, job.machineNo, job.jobId, job.bottleId, null)
  );
};

/** Add one packaging group (packType, packSize, cartons) into a job breakdown. Returns bottles added. */
const addPackGroupToLines = (
  lines: JobPackLine[],
  types: string[] | undefined,
  sizeRaw: string | undefined,
  cartonsRaw: string | undefined
): { addedLines: number; bottlesAdded: number } => {
  const cartons = parseInt(String(cartonsRaw ?? ''), 10);
  if (!Number.isFinite(cartons) || cartons <= 0) return { addedLines: 0, bottlesAdded: 0 };
  const parsedSize = parseInt(String(sizeRaw ?? ''), 10);
  const packSize = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0;
  const names = [...new Set(
    (Array.isArray(types) ? types : [])
      .map((t) => String(t ?? '').trim())
      .filter((t) => t.length > 0)
  )];
  if (names.length === 0) return { addedLines: 0, bottlesAdded: 0 };
  let bottlesAdded = 0;
  for (const packType of names) {
    const existing = lines.find((line) => line.packType === packType && line.packSize === packSize);
    const bottles = packSize * cartons;
    bottlesAdded += bottles;
    if (existing) {
      existing.cartons += cartons;
      existing.totalBottles += bottles;
    } else {
      lines.push({ packType, packSize, cartons, totalBottles: bottles });
    }
  }
  return { addedLines: names.length, bottlesAdded };
};

/** Add one slot's (packType, packSize) carton/bottle totals to a job breakdown. */
const accumulatePackLinesFromEntry = (
  lines: JobPackLine[],
  entry: QualityHourlyEntry,
  includeType3 = true
): void => {
  addPackGroupToLines(lines, entry.packing_category, entry.packing_size, entry.cartons);
  addPackGroupToLines(lines, entry.packing_category_2, entry.packing_size_2, entry.cartons_2);
  if (includeType3) {
    addPackGroupToLines(lines, entry.packing_category_3, entry.packing_size_3, entry.cartons_3);
  }
};

// ─── Shift-Wise Efficiency Report ─────────────────────────────
/** One machine's row of the Shift-Wise Efficiency Report
. */
interface ShiftWiseRow {
  machineNo: number;
  /** Actual bottles of each shift — null when the shift has no records. */
  actualUnits: (number | null)[];
  /** As-Per-Speed target bottles of each shift, used as the efficiency denominator. */
  targetUnits: number[];
  /** Efficiency % of each shift = actual units ÷ As-Per-Speed target units × 100. */
  efficiency: (number | null)[];
  /** Overall EFF% = summed actual units ÷ summed As-Per-Speed units × 100. */
  overallEff: number;
}

/** One (machine, job/bottle) row of the Shift Wise Cartons table — shift 1..3 breakdowns. */
interface ShiftWiseCartonsRow {
  key: string;
  machineNo: number;
  /** Production bottle id, displayed as the form's Bottle Code No. */
  bottleId: string;
  /** Packed bottle name that ran for this job/bottle on the selected date. */
  bottleName: string;
  /** [shift 1, shift 2, shift 3] stacked (pack type, pack size) carton lines. */
  shifts: JobPackLine[][];
  /** First appearance order of this job/bottle within the selected date. */
  firstOrder: number;
}

/** One printed/exported WH-F-08 line: a single pack type + pack size across shifts. */
interface CartonsDisplayRow {
  key: string;
  machineNo: number;
  bottleName: string;
  /** One matching line per shift, or undefined when that shift has no such pack. */
  shifts: (JobPackLine | undefined)[];
  cartons: number;
  bottles: number;
}

/**
 * One-decimal percentage for the Shift-Wise report — "85.0%", "88.6%", "93.1%".
 * Display formatting of the shown value only: the underlying calculated
 * figure is never stored rounded, and the Daily report's formatter is left
 * untouched. The precision mirrors the Hourly Production Monitor's own
 * displayed efficiency (grid cells and Day Avg / Summary row).
 */
const fmtPctWhole = (n: number | null): string =>
  (n === null ? '—' : `${n.toFixed(1)}%`);

/** Simple arithmetic average of the active (valid, non-null) machines of one
 *  Shift Efficiency % column — used only by that table's Total footer row. */
const averageActiveEff = (values: (number | null)[]): number | null => {
  const active = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return active.length
    ? active.reduce((sum, v) => sum + v, 0) / active.length
    : null;
};

/**
 * Builds the Shift-Wise Efficiency Report — a frontend-only view that reads
 * the already-loaded hourly records of the selected date and changes nothing
 * else (no new API call, no database or backend change, no shared mutable
 * state, and no change to the Hourly Production Monitor's own row cells).
 *
 * Every meaningful hourly HPR/Quality record of the selected date is grouped
 * by machine and by the report's own shift mapping (shiftIdForReportKey —
 * the same 24-slot mapping the Quality Module uses; manual splits inherit
 * their parent hour's shift), then per machine + shift:
 *
 *   • Actual Production — the ACTUAL bottles produced (TYPE 1 packing size ×
 *     cartons + TYPE 2 packing size_2 × cartons_2 + TYPE 3 packing size_3 ×
 *     cartons_3, falling back to bottles_in_nos — the same "Bottles in Nos."
 *     basis the Quality Module shows). Never theoretical/As-Per-Speed units and
 *     never draw in tons.
 *
 *   • Shift Efficiency % — the shift's summed actual bottles ÷ the shift's
 *     summed As-Per-Speed target bottles × 100. Targets use Speed/min × Gob ×
 *     each row's actual PRODUCTION minutes inside that shift, clipped to the
 *     shift's Production Timeline window so carry-in/Lehr Out minutes never
 *     leak into another shift's denominator. No efficiency value is averaged.
 *
 *   • Overall EFF% — this machine's summed actual bottles ÷ its summed
 *     As-Per-Speed target bottles × 100, the same direct ratio the Machine
 *     Wise Production and Efficiency total rows use. No stored efficiency is
 *     copied and no per-shift percentages are averaged.
 *
 * Row durations come from the shared Lehr Out timeline
 * (buildLayerOutTimeline over the rows' saved period_start/period_end), then
 * the Production Timeline (the same Packing Timeline shifted back by Lehr Out)
 * is clipped to the three shift windows. Split segments, shift-ending Lehr Out
 * differences and previous-day carry-in are therefore all counted exactly
 * once, in the shift where production actually happened.
 *
 * A shift with no records keeps null production, and a column with no valid
 * positive target keeps null efficiency, so the caller renders '—' instead of
 * inventing values. Values above 100% stay uncapped.
 */
const buildShiftWiseRows = (
  dayHourly: QualityDayHourly,
  machines: { code: string; gobCount: number }[]
): ShiftWiseRow[] => {
  const out: ShiftWiseRow[] = [];
  for (const machineNo of MACHINE_NOS) {
    const gob = machineGob(machineNo, machines);
    const byTime = dayHourly[String(machineNo)] ?? {};
    const ordered = getReportOrderedKeys(byTime);

    // Real per-row durations — the exact Lehr Out timeline the HPM stored
    // the segments' efficiencies with (previous day's carry-in into the day's
    // first row, shift-ending Lehr Out adjustments), rebuilt from the saved
    // period labels exactly like the Daily report does above.
    const { perShift } = layerOutInputsFromSavedPeriods(byTime, ordered);
    let carryInStartMinutes: number | null = null;
    const firstKey = ordered[0];
    const firstRow = firstKey ? byTime[firstKey] : undefined;
    if (firstRow?.period_start && firstRow?.period_end) {
      const start = toReportTimelineMinutes(firstRow.period_start);
      const end = toReportTimelineMinutes(firstRow.period_end);
      if (start !== null && end !== null) {
        let diff = end - start;
        if (diff <= 0) diff += 24 * 60;
        if (diff > 0 && diff < 24 * 60) {
          carryInStartMinutes = 1440 - diff;
        }
      }
    }
    const timelineSlots = buildLayerOutTimeline(ordered, perShift, carryInStartMinutes);
    const shiftIdxByKey: Record<string, number> = {};
    for (const key of ordered) {
      shiftIdxByKey[key] = Math.max(0, shiftIdForReportKey(key) - 1);
    }
    const productionSlots = buildProductionTimeline(ordered, timelineSlots, shiftIdxByKey, perShift);
    const shiftWindows = buildProductionShiftWindows(productionSlots);

    const hasRecord = [false, false, false];
    const actual = [0, 0, 0];
    const target = [0, 0, 0];

    for (const key of ordered) {
      const entry = byTime[key];
      if (!entry || !hasMeaningfulData(entry)) continue;
      const idx = shiftIdForReportKey(key) - 1;
      if (idx < 0 || idx > 2) continue;
      hasRecord[idx] = true;
      actual[idx] += hourlyUnits(entry);

      // Fallback Packing Timeline duration; the target denominator below uses
      // the Production Timeline minutes clipped to this shift instead.
      const slot = timelineSlots[key];
      const durationHours = slot
        ? slot.durationMinutes / 60
        : durationHoursForReportKey(ordered, key, timelineSlots);

      // As-Per-Speed target units of this row = Speed/min × Gob × the row's
      // actual PRODUCTION minutes inside this shift. Clipping to the shift
      // window keeps carry-in/Lehr Out minutes from leaking into another shift.
      const shiftMinutes = productionMinutesForShift(
        productionSlots[key],
        shiftWindows[idx],
        durationHours
      );
      const theoretical = calculateTheoreticalBottles(
        parseFloat(entry.speed_per_min),
        gob,
        shiftMinutes / 60
      );
      if (Number.isFinite(theoretical) && theoretical > 0) target[idx] += theoretical;
    }

    out.push({
      machineNo,
      actualUnits: hasRecord.map((seen, i) => (seen ? actual[i] : null)),
      targetUnits: target,
      efficiency: hasRecord.map((seen, i) =>
        seen ? calcUnitEfficiency(actual[i], target[i]) : null
      ),
      // Overall EFF% is the direct ratio of this machine's own totals, exactly
      // like the Machine Total row. The shift percentages above remain separate
      // shift-by-shift figures and are never averaged into this value.
      overallEff: summaryEfficiency(
        actual.reduce((sum, value) => sum + value, 0),
        target.reduce((sum, value) => sum + value, 0)
      ),
    });
  }
  return out;
};

export interface QualityReportHandle {
  refresh: (targetDateKey?: string) => Promise<boolean>;
}

// ─── Report ────────────────────────────────────────────────────────────────
/**
 * The report is read-only and has no date state of its own: `date` is the
 * single selected date owned by the Quality Module's Hourly Production Monitor
 * controls, so both sections always show the same day.
 */
export const QualityReport = React.forwardRef<QualityReportHandle, { date: Date }>(({ date }, ref) => {
  const erpContext = useERP();
  const { machines, bottles } = erpContext;


  // ── Bottle Names ───────────────────────────────────────────────────────────
  // Each entry's bottle id resolves to its own name from the bottle master,
  // with mapped child names used only for child ids absent from the master.
  const [childNamesByParent, setChildNamesByParent] = useState<Map<string, { id: string; name: string }[]>>(() => new Map());
  useEffect(() => {
    let cancelled = false;
    planningRepository
      .fetchParentChildMappings()
      .then((res) => {
        if (cancelled || !res.ok) return;
        const grouped = new Map<string, { id: string; name: string }[]>();
        for (const m of res.mappings) {
          const id = String(m.childBottleId ?? '').trim();
          const name = String(m.childBottleName ?? '').trim();
          if (!id || !name) continue;
          const list = grouped.get(m.parentBottleId);
          if (list) list.push({ id, name });
          else grouped.set(m.parentBottleId, [{ id, name }]);
        }
        setChildNamesByParent(grouped);
      })
      .catch(() => { /* keep the report correct without child names */ });
    return () => { cancelled = true; };
  }, []);

  const bottleNameById = useMemo(() => {
    const byId = new Map<string, string>();
    for (const b of bottles) {
      const id = String(b.id ?? '').trim();
      const name = String(b.name ?? '').trim();
      if (id && name) byId.set(id, name);
    }
    for (const children of childNamesByParent.values()) {
      for (const child of children) {
        if (!byId.has(child.id)) byId.set(child.id, child.name);
      }
    }
    return byId;
  }, [bottles, childNamesByParent]);

  const [hourly, setHourly] = useState<QualityDayHourly>({});
  // The date the stored `hourly` was loaded for. Rows are only ever built
  // from it while it matches the selected date, so a date change can never
  // show another day's records under the new date while the fetch is in
  // flight — the report always reflects the selected 24-hour window only.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  // Hide/Show Total — controls every total row of the Daily Production
  // Performance Report together (machine-wise totals + the bottom Grand Total).
  // Purely a display toggle: no data is re-fetched and no calculation changes.
  const [totalsHidden, setTotalsHidden] = useState(false);

  // Job-wise rows for the same selected date. `jobLoadedKey` mirrors
  // `loadedKey`: the job table is only ever rendered while these rows belong
  // to the selected date, so a date change can never flash another day's jobs.
  const [jobRows, setJobRows] = useState<QualityJobRow[]>([]);
  const [jobLoadedKey, setJobLoadedKey] = useState<string | null>(null);
  const [jobRowsOk, setJobRowsOk] = useState(false);

  // Print area — the only part of the page the Print button sends to the
  // printer.
  const printAreaRef = useRef<HTMLDivElement | null>(null);
  // Shift Wise Cartons has its own Print button: isolating this card keeps the
  // other reports on the page untouched and sends only WH-F-08 to the printer.
  const cartonsPrintAreaRef = useRef<HTMLDivElement | null>(null);
  // Identifies the newest load. A response for a superseded request (a date
  // change, an unmount, or a newer Refresh) is discarded instead of applied,
  // so the table can never end up showing one request's numbers under another.
  const requestRef = useRef(0);
  // Read-only cache of prior days fetched for the Overall Pack Type / Cartons
  // columns. Per component session: switching dates or refreshing reuses the
  // days already fetched for any job that started earlier. The counter is the
  // render trigger for completed loads (the map itself is a ref, so mutating it
  // does not by itself re-render).
  const priorDaysCacheRef = useRef<Map<string, QualityDayHourly>>(new Map());
  const forcePriorDaysRef = useRef(false);
  const [priorDaysReady, setPriorDaysReady] = useState(0);
  const [priorDaysRefreshTick, setPriorDaysRefreshTick] = useState(0);

  const dateKey = toIso(date);
  const dateLabel = toDisplay(date);
  const [dateDd, dateMm, dateYyyy] = dateLabel.split('-');
  const whF08DateHeading = `DAILY PRODUCTION REPORT ${dateDd}/${dateMm}/${dateYyyy}`;

  /**
   * The report's single data entry point: the existing qualityRepository call
   * for GET /api/production/quality/daily/. The first load and the Refresh
   * button both run it, so a refresh re-reads the same production date from the
   * database through the same API — no local cache. The job-wise rows for the
   * same date are fetched alongside it and share the same request token.
   */
  const localClientId = useMemo(() => getQualityClientId(), []);
  const reportDateRef = useRef(dateKey);
  reportDateRef.current = dateKey;
  const syncDebounceTimerRef = useRef<number | null>(null);
  const lastRemoteSeqByDateRef = useRef<Record<string, number>>({});

  const loadDay = useCallback(async (targetKey: string, options: { force?: boolean; silent?: boolean } = {}): Promise<boolean> => {
    const token = (requestRef.current += 1);
    if (!options.silent) setLoading(true);
    if (options.force) {
      priorDaysCacheRef.current.delete(targetKey);
    }
    // Job-wise rows for the SAME date, fetched in parallel with the hourly
    // records so the first load and the Refresh button keep both tables in
    // sync. A failure only affects the job table: it falls back to rows
    // derived from the hourly data below and leaves this report untouched.
    const jobsPromise = qualityRepository
      .loadJobs(targetKey, { force: options.force })
      .then(({ rows, ok }) => {
        if (token !== requestRef.current) return true;
        setJobRows(ok === false ? [] : rows);
        setJobRowsOk(ok !== false);
        setJobLoadedKey(targetKey);
        return ok !== false;
      })
      .catch(() => {
        if (token !== requestRef.current) return true;
        setJobRows([]);
        setJobRowsOk(false);
        setJobLoadedKey(targetKey);
        return false;
      });
    let hourlyOk = true;
    try {
      const { hourly: day, ok, error } = await qualityRepository.load(targetKey, { force: options.force });
      if (token !== requestRef.current) return true;
      if (!options.silent) setLoading(false);
      if (ok === false) {
        hourlyOk = false;
        if (!options.silent) {
          setLoadError(error || 'Could not load saved data.');
          setLoadedKey(targetKey);
          setHourly({});
        }
      } else {
        setLoadError('');
        setLoadedKey(targetKey);
        setHourly(day ?? {});
      }
    } catch (err) {
      if (token !== requestRef.current) return true;
      hourlyOk = false;
      if (!options.silent) {
        setLoading(false);
        setLoadError(err instanceof Error && err.message ? err.message : 'Could not load saved data.');
        setLoadedKey(targetKey);
        setHourly({});
      }
    }
    await jobsPromise;
    return hourlyOk;
  }, []);

  // Load the existing HPR/Quality records for the selected date.
  useEffect(() => {
    void loadDay(dateKey);
    return () => {
      // Abandon the in-flight response when the selected date changes or the
      // report unmounts, so a late answer can never be written into state.
      requestRef.current += 1;
    };
  }, [dateKey, loadDay]);

  /**
   * Print — prints the report only. Everything outside the report card is
   * marked as hidden, the browser prints the isolated report, and the page is
   * restored as soon as the dialog closes. The printed table is the rendered
   * one, so title, report date, columns and every figure are exactly what the
   * screen shows.
   */
  const handlePrint = useCallback(() => {
    const area = printAreaRef.current;
    if (!area) return;
    // The Quality Module's print CSS hides every .qm-content-scroll child
    // without .qm-active-view; this flag lets the report override it.
    document.body.classList.add('dppr-report-printing');
    const hidden = isolateReportForPrint(area);
    // Restored only once the browser has actually finished printing. Restoring
    // synchronously after window.print() would strip the isolation in browsers
    // where the print job renders asynchronously, printing the whole page.
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      releaseReportForPrint(hidden);
      document.body.classList.remove('dppr-report-printing');
      window.removeEventListener('afterprint', restore);
    };
    window.addEventListener('afterprint', restore);
    try {
      window.print();
    } catch {
      // Printing unavailable/blocked — never leave the page in the isolated
      // state, which would hide everything but this report on screen.
      restore();
    }
  }, []);

  /** Print only the Shift Wise Cartons WH-F-08 card, restoring on afterprint/error. */
  const handleCartonsPrint = useCallback(() => {
    const area = cartonsPrintAreaRef.current;
    if (!area) return;
    // The Quality Module hides every .qm-content-scroll child that is not an
    // .qm-active-view while printing. This report is not an active view, so
    // without this flag + the matching print CSS override the preview is blank.
    document.body.classList.add('dppr-cartons-printing');
    const hidden = isolateReportForPrint(area);
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      releaseReportForPrint(hidden);
      document.body.classList.remove('dppr-cartons-printing');
      window.removeEventListener('afterprint', restore);
    };
    window.addEventListener('afterprint', restore);
    try {
      window.print();
    } catch {
      restore();
    }
  }, []);

  // The hourly records of the SELECTED date's 24-hour window only. Rows are
  // never built from the store while it still holds another date, so the
  // report can only ever show the currently selected report period.
  const dayHourly: QualityDayHourly = loadedKey === dateKey ? hourly : EMPTY_DAY;

  const displayBottleName = useCallback((bottleId: string): string => {
    const id = String(bottleId ?? '').trim();
    return id ? (bottleNameById.get(id) ?? id) : '—';
  }, [bottleNameById]);

  // Per-machine report rows — built strictly in this order:
  //   1. the machine's hourly HPR records are filtered to the selected
  //      24-hour reporting window (the same window the HRP renders),
  //   2. consecutive window records are grouped by their active bottle/job,
  //   3. one row is created per continuous bottle segment.
  // A machine therefore appears once, and only gains another row when the
  // bottle/job actually changed inside the window — never from a previous or
  // future day's part of a continuous job. Every figure below is summed from
  // that row's window records only.
  // Timeline slots are computed from period_start/period_end labels using the
  // shared Lehr Out timeline (buildLayerOutTimeline) which correctly handles
  // midnight crossings, variable Lehr Out times, and previous-day carry-in
  // with absolute timeline minutes (not modulo 1440).
  const rows = useMemo<MachineReportRow[]>(() => {
    const out: MachineReportRow[] = [];
    for (const machineNo of MACHINE_NOS) {
      const gob = machineGob(machineNo, machines);
      const byTime = dayHourly[String(machineNo)] ?? {};

      // Build ordered keys and reconstruct Layer Out timeline from saved periods
      const orderedKeys = getReportOrderedKeys(byTime);
      const { perShift } = layerOutInputsFromSavedPeriods(byTime, orderedKeys);

      // Compute absolute carry-in start minutes from first row's saved period.
      // layerOutInputsFromSavedPeriods returns carryMinutes as Lehr Out value (e.g., 40),
      // but buildLayerOutTimeline needs absolute timeline position (e.g., 1360).
      // For first row (9:00 AM key at timeline 0), its period_end is at 1440 in
      // continuous timeline. If period_start="7:40 AM", period_end="9:00 AM",
      // duration=80min, so carryInStartMinutes = 1440 - 80 = 1360.
      let carryInStartMinutes: number | null = null;
      const firstKey = orderedKeys[0];
      const firstRow = firstKey ? byTime[firstKey] : undefined;
      if (firstRow?.period_start && firstRow?.period_end) {
        const start = toReportTimelineMinutes(firstRow.period_start);
        const end = toReportTimelineMinutes(firstRow.period_end);
        if (start !== null && end !== null) {
          let diff = end - start;
          if (diff <= 0) diff += 24 * 60;
          if (diff > 0 && diff < 24 * 60) {
            carryInStartMinutes = 1440 - diff;
          }
        }
      }

      const timelineSlots = buildLayerOutTimeline(orderedKeys, perShift, carryInStartMinutes);

      // Convert to TimelineSlot format for splitMachineRuns
      const timelineSlotsByKey: Record<string, TimelineSlot> = {};
      for (const [key, slot] of Object.entries(timelineSlots)) {
        timelineSlotsByKey[key] = {
          startMinutes: slot.startMinutes,
          endMinutes: slot.endMinutes,
        };
      }

      // Production Time — the Packing Timeline shifted back by the applicable
      // Lehr Out minutes (the same builder the Hourly Production Monitor uses).
      // It supplies the row MIN and the exact production minutes used by the
      // shift efficiency denominators. Weight/speed/draw and the displayed
      // As-Per-Speed totals still use the Packing Timeline values below.
      const shiftIdxByKey: Record<string, number> = {};
      for (const key of orderedKeys) {
        shiftIdxByKey[key] = Math.max(0, shiftIdForReportKey(key) - 1);
      }
      const productionTimeSlotsByKey = buildProductionTimeline(
        orderedKeys,
        timelineSlots,
        shiftIdxByKey,
        perShift,
      );
      const shiftWindows = buildProductionShiftWindows(productionTimeSlotsByKey);

      for (const run of splitMachineRuns(machineNo, byTime, timelineSlotsByKey)) {
        const shiftUnits = [0, 0, 0];
        const shiftAsPerSpeedUnits = [0, 0, 0];
        let totalUnits = 0;
        let weightSum = 0;
        let weightHours = 0;
        let weightedWeight = 0;
        let weightedUnits = 0;
        let speedSum = 0;
        let speedHours = 0;

        for (const { slot, entry, durationHours } of run.points) {
          const units = hourlyUnits(entry);
          const speed = parseNum(entry.speed_per_min);
          const weight = hourlyWeight(entry, gob);
          const idx = slot.shift_id - 1;
          if (idx < 0 || idx > 2) continue;

          // Shift target units = Speed/min × Gob × this bottle's actual
          // PRODUCTION minutes inside this shift. The Production Timeline slot
          // is clipped to the shift window, so a shift-ending Lehr Out row or a
          // previous-day carry-in cannot add another shift's minutes to this
          // bottle's denominator. Multiple bottles on one machine therefore
          // contribute disjoint minute slices that sum to the shift's real
          // production minutes. The report's displayed "As Per Speed" Total
          // Units / Total Draw columns still use the packing-time values below.
          const shiftMinutes = productionMinutesForShift(
            productionTimeSlotsByKey[slot.time],
            shiftWindows[idx],
            durationHours
          );
          const theoretical = calculateTheoreticalBottles(speed, gob, shiftMinutes / 60);

          shiftUnits[idx] += units;
          totalUnits += units;

          if (Number.isFinite(theoretical) && theoretical > 0) {
            shiftAsPerSpeedUnits[idx] += theoretical;
          }

          if (weight !== null) {
            weightSum += weight * durationHours;
            weightHours += durationHours;
            if (units > 0) {
              weightedWeight += units * weight;
              weightedUnits += units;
            }
          }
          if (speed > 0) {
            speedSum += speed * durationHours;
            speedHours += durationHours;
          }
        }

        // Applicable weight/speed from the HPR data. Weight is production
        // weighted when several hours ran, so Actual Total Draw = Units ×
        // Weight / 1,000,000 stays exact across the whole period.
        const weight =
          weightedUnits > 0
            ? weightedWeight / weightedUnits
            : weightHours > 0
              ? weightSum / weightHours
              : 0;
        const speed = speedHours > 0 ? speedSum / speedHours : 0;

        // Actual Total Draw = Actual Total Units × Weight / 1,000,000
        const actualDraw = (weight * totalUnits) / 1_000_000;

        // Shift efficiency % = this run's actual units in the shift ÷ its
        // As-Per-Speed target units in the shift × 100.
        const shiftEff = shiftAsPerSpeedUnits.map((targetUnits, i) =>
          calcUnitEfficiency(shiftUnits[i], targetUnits)
        );

        // MIN — actual production runtime in minutes within the production day,
        // calculated from the run's actual start to end time using the
        // PRODUCTION TIME positions (Packing Timeline shifted back by Lehr Out).
        // Each key label is the END of its own period, so the run's window is
        // [first label − first duration, last label]: the first point's duration
        // locates the run's start, and the last label is the run's end. Every
        // split segment is a separate point with its own duration, so a split of
        // any length is included whole and adjacent jobs partition the day
        // without gaps or double-counting — a machine running the full day
        // totals exactly 1,440 minutes. Timeline minutes are continuous across
        // midnight, and the value is clamped to the production day's 1,440.
        let runtimeMinutes = 0;
        const first = run.points[0];
        const last = run.points[run.points.length - 1];
        if (run.points.length > 0 && first && last) {
          const firstSlot = productionTimeSlotsByKey ? productionTimeSlotsByKey[first.slot.time] : undefined;
          const lastSlot = productionTimeSlotsByKey ? productionTimeSlotsByKey[last.slot.time] : undefined;
          if (firstSlot && lastSlot) {
            const startMin = firstSlot.startMinutes;
            const endMin = lastSlot.endMinutes;
            runtimeMinutes = Math.round(Math.max(0, Math.min(1440, endMin - startMin)));
          } else {
            // Fallback: use ordering-derived positions when no actual period data.
            const firstMin = toReportTimelineMinutes(first.slot.time) ?? 0;
            const lastMin = toReportTimelineMinutes(last.slot.time) ?? firstMin;
            const startMin = firstMin - first.durationHours * 60;
            runtimeMinutes = Math.round(Math.max(0, Math.min(1440, lastMin - startMin)));
          }
        } else {
          runtimeMinutes = Math.round(
            run.points.reduce((sum, p) => sum + p.durationHours * 60, 0)
          );
        }

        const bottleName = displayBottleName(run.bottleId);

        // ── As Per Speed – Total Units & Total Draw ─────────────────────────
        // Calculated ONLY from what this report already displays for the row —
        // the average Speed and the applicable Weight (never from Bottle
        // Master), this machine's own Gob count (existing machine gob
        // configuration) and the row's MIN:
        //
        //   Total Units = Average Speed × Machine Gob × MIN
        //   Total Draw  = (Weight × Total Units) / 1,000,000
        //
        // Speed and Weight are taken at the exact single decimal the table
        // shows (fmt1), so both figures can be reproduced straight from the
        // displayed cells. Machine Total and Grand Total rows keep summing
        // these row values.
        const displaySpeed = Number.isFinite(speed) ? parseFloat(fmt1(speed)) : 0;
        const displayWeight = Number.isFinite(weight) ? parseFloat(fmt1(weight)) : 0;
        const asPerSpeedUnits = displaySpeed * gob * runtimeMinutes;
        const asPerSpeedDraw = (displayWeight * asPerSpeedUnits) / 1_000_000;

        // Overall efficiency % = this bottle row's total actual units ÷ its
        // As-Per-Speed total units.
        const overallEff = calcUnitEfficiency(totalUnits, asPerSpeedUnits);

        out.push({
          machineNo,
          rowKey: `${machineNo}-${run.runIndex}-${run.runKey}`,
          bottleName,
          packingName: bottleName,
          weight,
          speed,
          runtimeMinutes,
          asPerSpeedUnits,
          asPerSpeedDraw,
          shiftUnits,
          actualUnits: totalUnits,
          actualDraw,
          shiftEff,
          overallEff,
          shiftAsPerSpeedUnits,
        });
      }
    }
    return out;
  }, [dayHourly, machines, displayBottleName]);

  // Total row — quantities are straight sums. Every efficiency % is the ratio
  // of summed actual units to summed As-Per-Speed target units for that column;
  // no stored or per-segment efficiency value is averaged.
  const totals = useMemo(() => {
    const shiftUnits = [0, 0, 0];
    const shiftAsPerSpeedUnits = [0, 0, 0];
    let asPerSpeedUnits = 0;
    let asPerSpeedDraw = 0;
    let actualUnits = 0;
    let actualDraw = 0;
    let runtimeMinutes = 0;
    for (const r of rows) {
      asPerSpeedUnits += r.asPerSpeedUnits;
      asPerSpeedDraw += r.asPerSpeedDraw;
      actualUnits += r.actualUnits;
      actualDraw += r.actualDraw;
      runtimeMinutes += r.runtimeMinutes;
      r.shiftUnits.forEach((u, i) => {
        shiftUnits[i] += u;
      });
      r.shiftAsPerSpeedUnits.forEach((targetUnits, i) => {
        shiftAsPerSpeedUnits[i] += targetUnits;
      });
    }
    const shiftEff = shiftAsPerSpeedUnits.map((targetUnits, i) =>
      calcUnitEfficiency(shiftUnits[i], targetUnits)
    );
    const overallEff = calcUnitEfficiency(actualUnits, asPerSpeedUnits);
    return { shiftUnits, asPerSpeedUnits, asPerSpeedDraw, actualUnits, actualDraw, shiftEff, overallEff, runtimeMinutes };
  }, [rows]);

  const hasData = rows.some((r) => r.asPerSpeedUnits > 0 || r.actualUnits > 0);

  // Weight Efficiency % for the selected day — (Actual Total Draw / Total Draw
  // as per Speed) × 100, computed from the existing report totals above.
  // Null-safe: a zero/missing as-per-speed draw renders as '—', never NaN,
  // Infinity or a division by zero. Existing efficiency calculations are untouched.
  const weightEfficiency = calcWeightEfficiency(totals.actualDraw, totals.asPerSpeedDraw);

  // Shift-Wise Production & Efficiency Report — one row per machine, grouped
  // from the SAME already-loaded hourly records (dayHourly) of the selected
  // date but calculated by its own helper: actual bottles plus an independent
  // efficiency for each machine + shift. Overall EFF% is this machine's own
  // actual ÷ As-Per-Speed ratio, matching the Machine Total rows. It never
  // reads or changes the Daily report's rows/totals above, the job-wise rows
  // below, the API or the database.
  const shiftWiseRows = useMemo<ShiftWiseRow[]>(
    () => buildShiftWiseRows(dayHourly, machines),
    [dayHourly, machines]
  );
  // True once at least one hourly record sits behind the Shift-Wise table —
  // only used for its own "no records" note, never for a calculation.
  const hasShiftWiseData = shiftWiseRows.some((r) => r.actualUnits.some((v) => v !== null));

  // Shift Wise Cartons — a read-only (pack type, pack size) carton breakdown of
  // the same already-loaded dayHourly records, grouped per machine + job/bottle
  // so each bottle run gets its own row (instead of one merged machine row).
  // It reuses the job table's accumulatePackLinesFromEntry helper and touches
  // no efficiency formula, API call, or other report table.
  const shiftWiseCartonsRows = useMemo<ShiftWiseCartonsRow[]>(() => {
    const rows: ShiftWiseCartonsRow[] = [];
    for (const machineNo of MACHINE_NOS) {
      const byTime = dayHourly[String(machineNo)] ?? {};
      const byJob = new Map<string, ShiftWiseCartonsRow>();
      let firstOrder = 0;
      for (const key of getReportOrderedKeys(byTime)) {
        const entry = byTime[key];
        if (!entry || !hasMeaningfulData(entry)) continue;
        const jobId = entryJob(entry);
        const bottleId = entryBottle(entry);
        // Job ID defines the run; entries without one stay keyed by bottle id,
        // matching the job-wise grouping on the selected date.
        const rowKey = `${machineNo}|${jobId || bottleId}|${bottleId}`;
        let row = byJob.get(rowKey);
        if (!row) {
          row = {
            key: rowKey,
            machineNo,
            bottleId,
            bottleName: bottleId ? displayBottleName(bottleId) : '—',
            shifts: [[], [], []],
            firstOrder,
          };
          firstOrder += 1;
          byJob.set(rowKey, row);
        }
        const shiftIndex = Math.max(0, Math.min(2, shiftIdForReportKey(key) - 1));
        accumulatePackLinesFromEntry(row.shifts[shiftIndex], entry);
      }
      if (byJob.size === 0) {
        // One placeholder row so a machine with no records still appears.
        rows.push({
          key: `${machineNo}|placeholder`,
          machineNo,
          bottleId: '',
          bottleName: '—',
          shifts: [[], [], []],
          firstOrder: 0,
        });
      } else {
        rows.push(...byJob.values());
      }
    }
    return rows.sort(
      (a, b) => a.machineNo - b.machineNo || a.firstOrder - b.firstOrder
    );
  }, [dayHourly, displayBottleName]);

  // WH-F-08 displays one row per (pack type, pack size) combination. The same
  // already-loaded lines are grouped — never recalculated — so a bottle with
  // ST and BT gets two clean single-line rows instead of stacked cell text.
  const shiftWiseCartonsDisplayRows = useMemo<CartonsDisplayRow[]>(() => {
    const out: CartonsDisplayRow[] = [];
    for (const row of shiftWiseCartonsRows) {
      const byPack = new Map<string, {
        packType: string;
        shifts: (JobPackLine | undefined)[];
      }>();
      for (let shiftIndex = 0; shiftIndex < 3; shiftIndex++) {
        for (const line of row.shifts[shiftIndex]) {
          const packType = line.packType.trim() || '—';
          const key = `${packType}|${line.packSize}`;
          let entry = byPack.get(key);
          if (!entry) {
            entry = { packType, shifts: [undefined, undefined, undefined] };
            byPack.set(key, entry);
          }
          const existing = entry.shifts[shiftIndex];
          if (existing) {
            existing.cartons += line.cartons;
            existing.totalBottles += line.totalBottles;
          } else {
            entry.shifts[shiftIndex] = { ...line, packType };
          }
        }
      }

      const pushRow = (key: string, shifts: (JobPackLine | undefined)[]): void => {
        out.push({
          key: `${row.key}|${key}`,
          machineNo: row.machineNo,
          bottleName: row.bottleName,
          shifts,
          cartons: shifts.reduce((sum, line) => sum + (line?.cartons ?? 0), 0),
          bottles: shifts.reduce((sum, line) => sum + (line?.totalBottles ?? 0), 0),
        });
      };

      if (byPack.size === 0) {
        // Keep a machine with no records visible, as before.
        pushRow('empty', [undefined, undefined, undefined]);
      } else {
        for (const [key, entry] of byPack) pushRow(key, entry.shifts);
      }
    }
    return out;
  }, [shiftWiseCartonsRows]);

  // Sum cartons and bottles across all rows for each shift (footer row only).
  const shiftWiseCartonsTotals = [0, 1, 2].map((shiftIndex) =>
    shiftWiseCartonsRows.reduce(
      (sum, row) =>
        sum + row.shifts[shiftIndex].reduce((cartons, line) => cartons + line.cartons, 0),
      0
    )
  );
  const shiftWiseBottlesTotals = [0, 1, 2].map((shiftIndex) =>
    shiftWiseCartonsRows.reduce(
      (sum, row) =>
        sum + row.shifts[shiftIndex].reduce((bottles, line) => bottles + line.totalBottles, 0),
      0
    )
  );
  const shiftWiseGrandTotalBottles = shiftWiseBottlesTotals.reduce((sum, total) => sum + total, 0);
  const shiftWiseGrandTotalCartons = shiftWiseCartonsTotals.reduce((sum, total) => sum + total, 0);

  /** Export the Shift Wise Cartons WH-F-08 card as a styled Excel workbook. */
  const handleCartonsExport = useCallback(async () => {
    try {
      // Lazy-loaded like the other report exports so ExcelJS stays out of the
      // initial bundle. `any` matches the project's existing ExcelJS pattern.
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet(`WH-F-08 ${dateKey}`);
      worksheet.views = [{ showGridLines: false }];

      const BLUE = 'FFDBEAFE';       // #dbeafe
      const LIGHT_BLUE = 'FFEFF6FF'; // #eff6ff
      const BLUE_TEXT = 'FF1E40AF';  // #1e40af
      const GRID = 'FFBFDBFE';       // #bfdbfe
      const CELL_BORDER = 'FFCBD5E1'; // #cbd5e1
      const DARK_TEXT = 'FF1E293B';

      const setBorder = (cell: any, color: string): void => {
        cell.border = {
          top: { style: 'thin', color: { argb: color } },
          left: { style: 'thin', color: { argb: color } },
          bottom: { style: 'thin', color: { argb: color } },
          right: { style: 'thin', color: { argb: color } },
        };
      };

      const LAST_COL = 16; // 2 identifiers + 3×4 shift columns + 2 totals

      // Explicit widths keep wide formatted numbers from collapsing to #######.
      [6, 22, 8, 8, 9, 9, 8, 8, 9, 9, 8, 8, 9, 9, 16, 17]
        .forEach((width, index) => { worksheet.getColumn(index + 1).width = width; });

      // Rows 1-3 mirror the on-screen report header: "Quality Report" label,
      // company and report date. The table starts at row 4.
      const labelRow = worksheet.getRow(1);
      labelRow.height = 22;
      labelRow.getCell(1).value = 'Quality Report';
      worksheet.mergeCells(1, 1, 1, LAST_COL);
      for (let c = 1; c <= LAST_COL; c++) {
        const cell = labelRow.getCell(c);
        cell.font = { bold: true, size: 13, color: { argb: BLUE_TEXT } };
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
        setBorder(cell, GRID);
      }

      const companyRow = worksheet.getRow(2);
      companyRow.height = 28;
      companyRow.getCell(1).value = WH_F08_COMPANY;
      worksheet.mergeCells(2, 1, 2, LAST_COL);
      for (let c = 1; c <= LAST_COL; c++) {
        const cell = companyRow.getCell(c);
        cell.font = { bold: true, size: 15, color: { argb: DARK_TEXT } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        setBorder(cell, GRID);
      }

      const dateRow = worksheet.getRow(3);
      dateRow.height = 22;
      dateRow.getCell(1).value = whF08DateHeading;
      worksheet.mergeCells(3, 1, 3, LAST_COL);
      for (let c = 1; c <= LAST_COL; c++) {
        const cell = dateRow.getCell(c);
        cell.font = { bold: true, size: 11, color: { argb: DARK_TEXT } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        setBorder(cell, GRID);
      }

      // Rows 4-5: identifier columns span both rows, then the exact
      // Shift 1/2/3 and Total groups/sub-headers used on screen and in print.
      const groupRow = worksheet.getRow(4);
      groupRow.height = 22;
      ['M/C', 'Bottle Description']
        .forEach((label, index) => { groupRow.getCell(index + 1).value = label; });
      [0, 1, 2].forEach((shiftIndex) => {
        const start = 3 + shiftIndex * 4;
        groupRow.getCell(start).value = `Shift ${shiftIndex + 1}`;
        worksheet.mergeCells(4, start, 4, start + 3);
      });
      groupRow.getCell(15).value = 'Total';
      worksheet.mergeCells(4, 15, 4, 16);
      [1, 2].forEach((col) => { worksheet.mergeCells(4, col, 5, col); });
      for (let c = 1; c <= LAST_COL; c++) {
        const cell = groupRow.getCell(c);
        cell.font = { bold: true, size: 9, color: { argb: BLUE_TEXT } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        setBorder(cell, GRID);
      }

      const subRow = worksheet.getRow(5);
      subRow.height = 20;
      for (let shiftIndex = 0; shiftIndex < 3; shiftIndex++) {
        const start = 3 + shiftIndex * 4;
        ['Pack Type', 'Pack Size', 'Cartons', 'Bottles']
          .forEach((label, offset) => { subRow.getCell(start + offset).value = label; });
      }
      subRow.getCell(15).value = 'Cartons';
      subRow.getCell(16).value = 'Bottles';
      for (let c = 3; c <= LAST_COL; c++) {
        const cell = subRow.getCell(c);
        cell.font = { bold: true, size: 8.5, color: { argb: BLUE_TEXT } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: LIGHT_BLUE } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        setBorder(cell, GRID);
      }

      // One Excel row per pack-type line, matching the on-screen single-line
      // rows. Numbers are written numerically with #,##0 so wide values such as
      // 1,660,040 stay legible instead of truncating to #######.
      let rowNum = 6;
      shiftWiseCartonsDisplayRows.forEach((row, index) => {
        const excelRow = worksheet.getRow(rowNum);
        excelRow.height = 18;

        excelRow.getCell(1).value = row.machineNo;
        excelRow.getCell(2).value = row.bottleName || '—';
        row.shifts.forEach((line, shiftIndex) => {
          const col = 3 + shiftIndex * 4;
          excelRow.getCell(col).value = line?.packType || '—';
          excelRow.getCell(col + 1).value = line && line.packSize > 0 ? line.packSize : '—';
          excelRow.getCell(col + 2).value = line ? line.cartons : '—';
          excelRow.getCell(col + 3).value = line ? line.totalBottles : '—';
        });
        excelRow.getCell(15).value = row.cartons > 0 ? row.cartons : '—';
        excelRow.getCell(16).value = row.bottles > 0 ? row.bottles : '—';

        for (let c = 1; c <= LAST_COL; c++) {
          const cell = excelRow.getCell(c);
          cell.font = {
            size: 9,
            color: { argb: DARK_TEXT },
            bold: c <= 2 || c >= 15,
          };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: index % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' },
          };
          cell.alignment = {
            horizontal: c === 2 ? 'left' : 'center',
            vertical: 'middle',
            wrapText: true,
          };
          if (typeof cell.value === 'number') cell.numFmt = '#,##0';
          setBorder(cell, CELL_BORDER);
        }
        rowNum++;
      });

      // Clean TOTAL row: label spans the identifier columns, shift
      // carton/bottle totals sit under their shift groups, grand totals at the
      // end. No pack-type summary rows are added.
      const totalExcelRow = worksheet.getRow(rowNum);
      totalExcelRow.height = 22;
      totalExcelRow.getCell(1).value = 'TOTAL';
      worksheet.mergeCells(rowNum, 1, rowNum, 2);
      [0, 1, 2].forEach((shiftIndex) => {
        const col = 3 + shiftIndex * 4;
        totalExcelRow.getCell(col + 2).value = shiftWiseCartonsTotals[shiftIndex];
        totalExcelRow.getCell(col + 3).value = shiftWiseBottlesTotals[shiftIndex];
      });
      totalExcelRow.getCell(15).value = shiftWiseGrandTotalCartons;
      totalExcelRow.getCell(16).value = shiftWiseGrandTotalBottles;
      for (let c = 1; c <= LAST_COL; c++) {
        const cell = totalExcelRow.getCell(c);
        cell.font = { bold: true, size: 9, color: { argb: BLUE_TEXT } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        if (typeof cell.value === 'number') cell.numFmt = '#,##0';
        setBorder(cell, GRID);
      }

      worksheet.pageSetup = {
        paperSize: 9, // A4
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        horizontalCentered: true,
        margins: { left: 0.25, right: 0.25, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
      };

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = `Shift-Wise-Cartons-WH-F-08_${dateKey}.xlsx`;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.error('Shift Wise Cartons WH-F-08 Excel export failed', err);
    }
  }, [
    whF08DateHeading,
    dateKey,
    shiftWiseCartonsDisplayRows,
    shiftWiseCartonsTotals,
    shiftWiseBottlesTotals,
    shiftWiseGrandTotalCartons,
    shiftWiseGrandTotalBottles,
  ]);

  // Shift Efficiency % total — the same direct actual ÷ As-Per-Speed ratio as
  // the per-machine Overall EFF% cells, summed across every machine row. Used
  // by both the Shift Efficiency footer and the Machine Wise Grand Total.
  const shiftOverallTotalEff = summaryEfficiency(
    shiftWiseRows.reduce(
      (sum, r) => sum + r.actualUnits.reduce<number>((s, v) => s + (v ?? 0), 0),
      0
    ),
    shiftWiseRows.reduce(
      (sum, r) => sum + r.targetUnits.reduce<number>((s, v) => s + v, 0),
      0
    )
  );

  // Machine-wise totals — aggregated ONLY from the original bottle/job rows of
  // each machine (never from another total row), so the Grand Total below can
  // keep aggregating the same original rows without double-counting. Each
  // efficiency % is actual units ÷ As-Per-Speed target units for that column.
  const machineTotals = useMemo(() => {
    const map = new Map<number, {
      machineNo: number;
      asPerSpeedUnits: number;
      asPerSpeedDraw: number;
      shiftUnits: number[];
      actualUnits: number;
      actualDraw: number;
      runtimeMinutes: number;
      shiftEff: (number | null)[];
      overallEff: number | null;
    }>();
    for (const machineNo of MACHINE_NOS) {
      const shiftUnits = [0, 0, 0];
      const shiftAsPerSpeedUnits = [0, 0, 0];
      let asPerSpeedUnits = 0;
      let asPerSpeedDraw = 0;
      let actualUnits = 0;
      let actualDraw = 0;
      let runtimeMinutes = 0;
      for (const r of rows) {
        if (r.machineNo !== machineNo) continue;
        asPerSpeedUnits += r.asPerSpeedUnits;
        asPerSpeedDraw += r.asPerSpeedDraw;
        actualUnits += r.actualUnits;
        actualDraw += r.actualDraw;
        runtimeMinutes += r.runtimeMinutes;
        r.shiftUnits.forEach((u, i) => {
          shiftUnits[i] += u;
        });
        r.shiftAsPerSpeedUnits.forEach((targetUnits, i) => {
          shiftAsPerSpeedUnits[i] += targetUnits;
        });
      }
      map.set(machineNo, {
        machineNo,
        asPerSpeedUnits,
        asPerSpeedDraw,
        shiftUnits,
        actualUnits,
        actualDraw,
        runtimeMinutes,
        shiftEff: shiftAsPerSpeedUnits.map((targetUnits, i) =>
          summaryEfficiency(shiftUnits[i], targetUnits)
        ),
        overallEff: summaryEfficiency(actualUnits, asPerSpeedUnits),
      });
    }
    return map;
  }, [rows]);

  // Grand Total Overall EFF% — total actual units ÷ total As-Per-Speed target
  // units from the original rows, the same basis as the Grand Total row.
  const grandOverallEff = totals.overallEff;

  // Job-wise production summary — one row per (machineNo, jobId, bottleId)
  // active on the selected date. Job ID alone decides which hourly rows belong
  // to a job; no changeover-time or bottle-only backward traversal is used.
  const jobWiseCandidates = useMemo<JobWiseJobCandidate[]>(() => {
    if (jobLoadedKey !== dateKey) return [];
    return buildJobWiseCandidates(dateKey, dayHourly, jobRows, jobRowsOk);
  }, [jobLoadedKey, dateKey, dayHourly, jobRows, jobRowsOk]);

  const jobWiseRows = useMemo<JobWiseRow[]>(() => {
    if (jobLoadedKey !== dateKey) return [];
    const knownDays = new Map<string, QualityDayHourly>(priorDaysCacheRef.current);
    knownDays.set(dateKey, dayHourly);
    const out: JobWiseRow[] = [];

    for (const job of jobWiseCandidates) {
      const makeBucket = () => ({
        entryCount: 0,
        todayBreakdown: [] as JobPackLine[],
        overallBreakdown: [] as JobPackLine[],
        remarkSet: new Set<string>(),
        remarkTexts: [] as string[],
        rawUnits: 0,
      });
      const normalBucket = makeBucket();
      const noNameBucket = makeBucket();
      const sampleBucket = makeBucket();

      for (const iso of isoDatesInRange(job.startKey, dateKey)) {
        const day = knownDays.get(iso);
        if (!day) continue;
        const byTime = day[String(job.machineNo)] ?? {};
        for (const key of getReportOrderedKeys(byTime)) {
          const entry = byTime[key];
          if (!entry || !hasMeaningfulData(entry)) continue;
          if (entryJob(entry) !== job.jobId) continue;
          if (entryBottle(entry) !== job.bottleId) continue;

          const mainBucket = isNoNameExportEntry(entry) ? noNameBucket : normalBucket;
          const entrySample = isSampleEntry(entry);

          if (entrySample) {
            const sampleCheck: JobPackLine[] = [];
            const type3Info = addPackGroupToLines(
              sampleCheck,
              entry.packing_category_3,
              entry.packing_size_3,
              entry.cartons_3
            );
            if (type3Info.addedLines > 0) {
              sampleBucket.entryCount += 1;
              sampleBucket.rawUnits += type3Info.bottlesAdded;
              addPackGroupToLines(
                sampleBucket.overallBreakdown,
                entry.packing_category_3,
                entry.packing_size_3,
                entry.cartons_3
              );
              if (iso === dateKey) {
                addPackGroupToLines(
                  sampleBucket.todayBreakdown,
                  entry.packing_category_3,
                  entry.packing_size_3,
                  entry.cartons_3
                );
              }
              const type1 = packagingBottles(entry.packing_size, entry.cartons) ?? 0;
              const type2 = packagingBottles(entry.packing_size_2, entry.cartons_2) ?? 0;
              const mainUnits = type1 + type2;
              const hasMainPack =
                (entry.packing_category?.length ?? 0) > 0 ||
                !!entry.packing_size ||
                !!entry.cartons ||
                (entry.packing_category_2?.length ?? 0) > 0 ||
                !!entry.packing_size_2 ||
                !!entry.cartons_2;
              if (hasMainPack || mainUnits > 0) {
                mainBucket.entryCount += 1;
                mainBucket.rawUnits += mainUnits;
                accumulatePackLinesFromEntry(mainBucket.overallBreakdown, entry, false);
                if (iso === dateKey) {
                  accumulatePackLinesFromEntry(mainBucket.todayBreakdown, entry, false);
                  const t = String(entry.remarks ?? '').trim();
                  if (t && !mainBucket.remarkSet.has(t)) {
                    mainBucket.remarkSet.add(t);
                    mainBucket.remarkTexts.push(t);
                  }
                }
              }
              continue;
            }
          }

          mainBucket.entryCount += 1;
          mainBucket.rawUnits += hourlyUnits(entry);
          accumulatePackLinesFromEntry(mainBucket.overallBreakdown, entry, true);
          if (iso === dateKey) {
            accumulatePackLinesFromEntry(mainBucket.todayBreakdown, entry, true);
            const t = String(entry.remarks ?? '').trim();
            if (t && !mainBucket.remarkSet.has(t)) {
              mainBucket.remarkSet.add(t);
              mainBucket.remarkTexts.push(t);
            }
          }
        }
      }

      const baseItemName = displayBottleName(job.bottleId);
      const startSort = overnightShift(job.startDate);
      const dateText = fmtDateSlash(job.startDate);
      const timeText = fmtTime12(job.startDate);

      const pushBucketRow = (
        bucket: ReturnType<typeof makeBucket>,
        suffix: '' | 'no-name' | 'sample',
        bucketOrder: 0 | 1 | 2
      ) => {
        const overallTotal = bucket.overallBreakdown.reduce((sum, line) => sum + line.totalBottles, 0);
        // Production to Date is the Overall Total; r.units is only a fallback for
        // a job with no carton lines at all.
        const units = bucket.overallBreakdown.length > 0 ? overallTotal : bucket.rawUnits;
        const bucketName =
          suffix === 'no-name'
            ? `${baseItemName} (without name)`
            : suffix === 'sample'
              ? 'Sample Bottle'
              : baseItemName;
        out.push({
          key: suffix ? `${job.key}|${suffix}` : job.key,
          machineNo: job.machineNo,
          bottleId: job.bottleId,
          itemName: bucketName,
          packingName: bucketName,
          bucketOrder,
          dateText,
          timeText,
          startSort,
          units,
          packKey: job.key,
          startKey: job.startKey,
          todayBreakdown: bucket.todayBreakdown,
          overallBreakdown: bucket.overallBreakdown,
          remark: bucket.remarkTexts.map((t, idx) => `${idx + 1}. ${t}`).join('  '),
        });
      };

      if (normalBucket.entryCount > 0 || (noNameBucket.entryCount === 0 && sampleBucket.entryCount === 0)) {
        pushBucketRow(normalBucket, '', 0);
      }
      if (noNameBucket.entryCount > 0) {
        pushBucketRow(noNameBucket, 'no-name', 1);
      }
      if (sampleBucket.entryCount > 0) {
        pushBucketRow(sampleBucket, 'sample', 2);
      }
    }

    return out.sort(
      (a, b) =>
        a.machineNo - b.machineNo ||
        b.startSort.getTime() - a.startSort.getTime() ||
        (a.bucketOrder ?? 0) - (b.bucketOrder ?? 0)
    );
  }, [jobLoadedKey, dateKey, jobWiseCandidates, displayBottleName, priorDaysReady]);

  // Fetch every day from each job's startKey through the day before dateKey.
  useEffect(() => {
    if (jobLoadedKey !== dateKey || jobWiseCandidates.length === 0) return;
    const token = requestRef.current;
    let active = true;
    const forcePrior = forcePriorDaysRef.current;
    const datesToLoad = new Set<string>();
    for (const job of jobWiseCandidates) {
      for (const iso of isoDatesInRange(job.startKey, dateKey)) {
        if (iso !== dateKey) datesToLoad.add(iso);
      }
    }
    const orderedDates = [...datesToLoad].sort();
    const fetchPriorDays = async () => {
      let loadedAny = false;
      for (const iso of orderedDates) {
        if (!active || token !== requestRef.current) return;
        if (!forcePrior && priorDaysCacheRef.current.has(iso)) continue;
        const { hourly, ok } = await qualityRepository.load(iso, forcePrior ? { force: true } : undefined);
        if (!active || token !== requestRef.current) return;
        if (ok === false) continue;
        priorDaysCacheRef.current.set(iso, hourly);
        loadedAny = true;
      }
      if (active && token === requestRef.current) {
        forcePriorDaysRef.current = false;
        if (loadedAny) setPriorDaysReady((v) => v + 1);
      }
    };
    void fetchPriorDays().catch(() => {});
    return () => { active = false; };
  }, [jobLoadedKey, dateKey, jobWiseCandidates, priorDaysRefreshTick]);

  useImperativeHandle(
    ref,
    () => ({
      refresh: async (targetDateKey?: string): Promise<boolean> => {
        const key = targetDateKey ?? dateKey;
        priorDaysCacheRef.current.delete(key);
        for (const job of jobWiseCandidates) {
          for (const iso of isoDatesInRange(job.startKey, key)) {
            priorDaysCacheRef.current.delete(iso);
          }
        }
        priorDaysCacheRef.current.clear();
        forcePriorDaysRef.current = true;
        const ok = await loadDay(key, { force: true });
        setPriorDaysRefreshTick((v) => v + 1);
        return ok;
      },
    }),
    [dateKey, jobWiseCandidates, loadDay],
  );

  // Keep QualityReport (Efficiency, WH-F-08, Job-wise Production Summary) in
  // sync on both remote SSE mutations and local tab mutations, invalidating
  // cached prior days when any active job's history date changes.
  const trackedReportDates = useMemo(() => {
    const dates = new Set<string>([dateKey]);
    for (const job of jobWiseCandidates) {
      for (const iso of isoDatesInRange(job.startKey, dateKey)) {
        dates.add(iso);
      }
    }
    return [...dates].sort();
  }, [dateKey, jobWiseCandidates]);

  useEffect(() => {
    const handleUpdatedDate = (mutatedDate: string, immediate = false) => {
      if (mutatedDate !== dateKey) {
        if (priorDaysCacheRef.current.has(mutatedDate)) {
          priorDaysCacheRef.current.delete(mutatedDate);
          void qualityRepository
            .load(mutatedDate, { force: true })
            .then(({ hourly: priorHourly, ok }) => {
              if (ok !== false && reportDateRef.current === dateKey) {
                priorDaysCacheRef.current.set(mutatedDate, priorHourly);
                setPriorDaysReady((v) => v + 1);
              }
            })
            .catch(() => {});
        }
        return;
      }

      priorDaysCacheRef.current.delete(dateKey);
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
      if (immediate) {
        void loadDay(dateKey, { force: true, silent: true });
        return;
      }
      syncDebounceTimerRef.current = window.setTimeout(() => {
        syncDebounceTimerRef.current = null;
        if (reportDateRef.current === dateKey) {
          void loadDay(dateKey, { force: true, silent: true });
        }
      }, 180);
    };

    const unsubRemote = qualityRepository.subscribeQualityDaily(
      trackedReportDates,
      (evt: QualityDailyRealtimeEvent) => {
        if (evt.clientId && evt.clientId === localClientId) return;
        const prevSeq = lastRemoteSeqByDateRef.current[evt.date] ?? 0;
        if (evt.seq > 0 && evt.seq <= prevSeq) return;
        if (evt.seq > 0) lastRemoteSeqByDateRef.current[evt.date] = evt.seq;
        handleUpdatedDate(evt.date);
      },
      {
        onReconnect: () => {
          lastRemoteSeqByDateRef.current = {};
          priorDaysCacheRef.current.clear();
          handleUpdatedDate(dateKey, true);
        },
      },
    );

    const unsubLocal = qualityRepository.subscribeLocalQualityMutation((mutatedDate) => {
      handleUpdatedDate(mutatedDate);
    });

    return () => {
      unsubRemote();
      unsubLocal();
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
    };
  }, [dateKey, trackedReportDates, localClientId, loadDay]);

  const thStyle = (last = false): React.CSSProperties => ({
    padding: '7px 6px',
    color: C.headerText,
    fontWeight: 700,
    fontSize: '11px',
    letterSpacing: '0.03em',
    textTransform: 'uppercase',
    borderRight: last ? 'none' : `1px solid ${C.border}`,
    lineHeight: 1.3,
    verticalAlign: 'middle',
    textAlign: 'center',
    backgroundColor: C.headerBg,
  });

  const td: React.CSSProperties = {
    padding: '7px 8px',
    borderBottom: `1px solid ${C.border}`,
    borderRight: `1px solid ${C.border}`,
    fontSize: '12.5px',
    color: C.textMain,
    textAlign: 'center',
    whiteSpace: 'nowrap',
  };
  const tdLast: React.CSSProperties = { ...td, borderRight: 'none' };
  // Machine Wise Production & Efficiency: black, slightly bold body text;
  // machine-wise and Grand Total rows stay fully bold.
  const tdMw: React.CSSProperties = { ...td, color: '#000000', fontWeight: 500 };
  const tdMwLast: React.CSSProperties = { ...tdLast, color: '#000000', fontWeight: 500 };
  const tdMwTotal: React.CSSProperties = { ...td, color: '#000000', fontWeight: 700 };
  const tdMwTotalLast: React.CSSProperties = { ...tdLast, color: '#000000', fontWeight: 700 };
  // Job-wise packaging cells: one line per (pack type, pack size), with the
  // same line height in every cell so each line stays horizontally aligned
  // across the eight packaging columns on screen and in print.
  const tdPack: React.CSSProperties = { ...td, whiteSpace: 'normal', lineHeight: 1.35 };
  const tdPackLast: React.CSSProperties = { ...tdLast, whiteSpace: 'normal', lineHeight: 1.35 };
  // Job-wise table only: larger body text than the other report tables. Print
  // gets its own matching bump below (.dppr-job-table) without changing the
  // compact sizing of the Machine Wise / Shift Efficiency tables.
  const tdJob: React.CSSProperties = {
    ...td, fontSize: '13.5px', color: '#000000', fontWeight: 500,
  };
  const tdJobPack: React.CSSProperties = {
    ...tdPack, fontSize: '13.5px', color: '#000000', fontWeight: 500,
  };
  // Inner wrapper of every stacked pack cell: flex column keeps each
  // (pack type, pack size) line exactly opposite its cartons and bottles in
  // both the day-wise and the Overall groups. Applied inside the <td> so the
  // cell itself stays a table-cell.
  const packStackStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    lineHeight: 1.35,
  };
  /** Compact 2-line header labels for narrow Pack Type/Size columns. */
  const packHeader = (label: 'Pack Type' | 'Pack Size'): React.ReactNode =>
    label === 'Pack Type' ? (
      <>
        Pack
        <br />
        Type
      </>
    ) : (
      <>
        Pack
        <br />
        Size
      </>
    );

  /** One aligned value per breakdown line, or '—' when there is no breakdown. */
  const renderPackStack = (
    lines: JobPackLine[],
    value: (line: JobPackLine) => string
  ): React.ReactNode => {
    if (lines.length === 0) return '—';
    return (
      <div style={packStackStyle}>
        {lines.map((line) => (
          <div key={`${line.packType}|${line.packSize}`}>{value(line)}</div>
        ))}
      </div>
    );
  };

  // ── Shift-Wise Production & Efficiency Report styling ────────────────────
  // Same fonts, sizes and spacing as the tables above, with the mockup's
  // grouped pale-blue headers and subtle borders.
  const swBorder = '#bfdbfe';
  const swTh = (group = false, last = false): React.CSSProperties => ({
    padding: '7px 8px',
    color: '#1e40af',
    fontWeight: 600,
    fontSize: '11px',
    letterSpacing: '0.03em',
    textTransform: 'uppercase',
    lineHeight: 1.3,
    verticalAlign: 'middle',
    textAlign: 'center',
    // Group row (Actual Production / Efficiency %) a touch deeper than the
    // Shift 1/2/3 sub-header row beneath it.
    backgroundColor: group ? '#dbeafe' : '#eff6ff',
    borderRight: last ? 'none' : `1px solid ${swBorder}`,
    borderBottom: `1px solid ${swBorder}`,
  });
  const swThBottom = (last = false): React.CSSProperties => ({
    ...swTh(false, last),
    borderBottom: `2px solid ${swBorder}`,
  });

  const swTd: React.CSSProperties = {
    padding: '7px 10px',
    borderBottom: `1px solid ${C.border}`,
    borderRight: `1px solid ${C.border}`,
    fontSize: '12.5px',
    color: C.textMain,
    textAlign: 'center',
    whiteSpace: 'nowrap',
  };
  const swTdLast: React.CSSProperties = { ...swTd, borderRight: 'none' };

  return (
    // Rendered inside the Quality Module's already-padded container, so this
    // wrapper only adds spacing — no page padding (avoids double inset).
    <div className="dppr-print-root" ref={printAreaRef} style={{ marginTop: '16px' }}>
      <style>{`
        .dppr-table tbody tr:not(.dppr-m1):not(.dppr-m2):not(.dppr-m3):not(.dppr-m4):hover td { background-color: #f8fafc; }
        .dppr-table tbody tr.dppr-total:hover td { background-color: #f0f4fa; }
        .dppr-table tbody tr.dppr-machine-total:hover td { background-color: #eff6ff; }
        .dppr-table tbody tr.dppr-grand-total:hover td { background-color: #dbeafe; }
        .dppr-table tbody tr.dppr-m1:hover td { background-color: #ffffff; }
        .dppr-table tbody tr.dppr-m2:hover td { background-color: #ffffff; }
        .dppr-table tbody tr.dppr-m3:hover td { background-color: #ffffff; }
        .dppr-table tbody tr.dppr-m4:hover td { background-color: #ffffff; }

        /* Shift Efficiency % and Shift Wise Cartons stack vertically, each
           centered above the Machine Wise Production and Efficiency table.
           The efficiency card keeps its narrow width; the wider cartons table
           uses the remaining centred space and scrolls internally when
           needed. */
        .dppr-sw-card {
          width: 30%;
          max-width: 30%;
          margin: 0 auto 42px auto;
          box-sizing: border-box;
        }
        /* WH-F-08 spans the same full container width as the Machine Wise card
           below it and never scrolls horizontally — all 16 columns shrink and
           wrap into the available space. */
        .dppr-sw-cartons-card {
          width: 100%;
          max-width: 100%;
          margin: 0 auto 42px auto;
          box-sizing: border-box;
        }
        .dppr-sw-scroll {
          width: 100%;
          max-width: 100%;
          overflow-x: auto;
          overflow-y: hidden;
          -webkit-overflow-scrolling: touch;
        }
        .dppr-sw-scroll .dppr-table {
          width: 100%;
          min-width: 380px;
          table-layout: fixed;
          border-collapse: collapse;
        }
        .dppr-cartons-no-scroll {
          width: 100%;
          max-width: 100%;
          overflow: visible;
        }
        .dppr-cartons-no-scroll .dppr-table {
          width: 100% !important;
          min-width: 0 !important;
          table-layout: fixed !important;
        }
        .dppr-cartons-no-scroll .dppr-table th,
        .dppr-cartons-no-scroll .dppr-table td {
          white-space: normal !important;
          overflow-wrap: anywhere;
        }
        /* WH-F-08 report header — the same block is used on screen, in print
           and in the Excel sheet. Buttons live in its lower-right corner and
           never take part in the printed/exported report. */
        .dppr-cartons-report-header {
          padding: 10px 12px 8px;
          border-bottom: 2px solid #bfdbfe;
          text-align: center;
        }
        .dppr-cartons-header-top {
          position: relative;
          display: flex;
          justify-content: center;
          align-items: baseline;
          min-height: 20px;
        }
        .dppr-cartons-report-label {
          position: absolute;
          left: 0;
          top: 0;
          font-size: 15px;
          font-weight: 700;
          color: #1e40af;
          text-align: left;
        }
        .dppr-cartons-company {
          font-size: 16px;
          font-weight: 700;
          color: #1e293b;
          text-align: center;
        }
        .dppr-cartons-report-date {
          margin-top: 3px;
          font-size: 12px;
          font-weight: 700;
          color: #1e293b;
        }
        .dppr-cartons-header-bottom {
          display: flex;
          align-items: center;
          justify-content: flex-end;
          gap: 10px;
          margin-top: 7px;
          min-height: 27px;
        }
        .dppr-cartons-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }

        @media screen and (max-width: 1200px) {
          .dppr-sw-card { width: 45%; max-width: 45%; }
        }
        @media screen and (max-width: 1024px) {
          /* WH-F-08 Daily Production Report — tablet & mobile: compact header,
             hide Print/Export, and enable horizontal scroll with nowrap cells
             so numbers never break mid-value. */
          .dppr-cartons-report-header { padding: 8px 10px 6px; }
          .dppr-cartons-header-top { flex-direction: column; align-items: flex-start; gap: 2px; }
          .dppr-cartons-report-label { position: static; font-size: 13px; text-align: left; }
          .dppr-cartons-company { width: 100%; font-size: 14px; line-height: 1.25; text-align: center; }
          .dppr-cartons-report-date { font-size: 10.5px; line-height: 1.35; margin-top: 4px; }
          .dppr-cartons-header-bottom { display: none !important; }
          .dppr-cartons-actions { display: none !important; }
          .dppr-mw-actions { display: none !important; }
          .dppr-cartons-no-scroll {
            overflow-x: auto !important;
            overflow-y: hidden !important;
            -webkit-overflow-scrolling: touch;
          }
          .dppr-cartons-no-scroll .dppr-table {
            table-layout: auto !important;
            width: max-content !important;
            min-width: max(100%, 980px) !important;
          }
          .dppr-cartons-no-scroll .dppr-table th,
          .dppr-cartons-no-scroll .dppr-table td {
            white-space: nowrap !important;
            overflow-wrap: normal !important;
            font-size: 10.5px !important;
            padding: 5px 6px !important;
            line-height: 1.25 !important;
          }
          .dppr-cartons-no-scroll .dppr-table td.dppr-cartons-bottle-desc {
            white-space: normal !important;
            min-width: 140px;
            max-width: 220px;
          }
        }
        @media screen and (max-width: 900px) {
          .dppr-sw-card { width: 70%; max-width: 70%; }
        }
        @media screen and (max-width: 640px) {
          .dppr-sw-card { width: 100%; max-width: 100%; }
          .dppr-sw-scroll .dppr-table { min-width: 400px; }
        }
        @media print {
          .dppr-table tbody tr:hover td { background-color: transparent; }
          .dppr-table tbody tr.dppr-total:hover td { background-color: #f0f4fa; }
          .dppr-table tbody tr.dppr-machine-total:hover td { background-color: #eff6ff; }
          .dppr-table tbody tr.dppr-grand-total:hover td { background-color: #dbeafe; }

          /* Applied by the Print button: everything except this report leaves
             the printed page, so only the report is sent to the printer. */
          [${PRINT_HIDDEN_ATTR}] { display: none !important; }

          /* Screen-only chrome is dropped and the table is given the full
             landscape page width, so all 12 columns print instead of being
             clipped by the screen min-width / horizontal scroller. */
          .dppr-print-root { margin-top: 0 !important; }
          .dppr-print-root .dppr-card { border: none !important; border-radius: 0 !important; box-shadow: none !important; }

          /* Main report print: keep the QualityReport root visible despite the
             Quality Module's .qm-active-view print rule. */
          body.dppr-report-printing { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          body.dppr-report-printing .print-container .qm-content-scroll > .dppr-print-root {
            display: block !important;
          }

          /* WH-F-08 is isolated by its own Print button and spans the full
             landscape page; its report header is shared with the screen/export. */
          .dppr-sw-cartons-card { width: 100% !important; max-width: none !important; margin: 0 !important; }

          .dppr-print-root .dppr-table-scroll { overflow: visible !important; }
          .dppr-print-root .dppr-table { width: 100% !important; min-width: 0 !important; table-layout: fixed !important; }
          .dppr-print-root .dppr-table th,
          .dppr-print-root .dppr-table td { padding: 1px 2px !important; font-size: 7px !important; line-height: 1.15 !important; white-space: normal !important; }
          .dppr-print-root .dppr-table thead tr:first-child th { font-size: 6.5px !important; }
          .dppr-print-root .dppr-table thead { display: table-header-group; }
          .dppr-print-root .dppr-table tr { page-break-inside: avoid; page-break-after: auto; }

          /* Job-wise summary keeps its larger on-screen text in print too,
             without resizing the other two report tables. */
          .dppr-print-root .dppr-job-table th,
          .dppr-print-root .dppr-job-table td { font-size: 8px !important; line-height: 1.35 !important; }
          .dppr-print-root .dppr-table.dppr-job-table thead tr:first-child th { font-size: 7.5px !important; }

          /* ── Shift Wise Cartons WH-F-08 full-size landscape print ─────────────
             The Quality Module hides every .qm-content-scroll child that is not
             .qm-active-view during ordinary prints; this report is not an
             active view, so the body flag set by its Print button keeps it on
             the page. The .dppr-cartons-print-active class scopes the larger,
             legible typography so the other report tables keep their rules. */
          @page { size: landscape; margin: 8mm; }
          body.dppr-cartons-printing { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          body.dppr-cartons-printing .print-container .qm-content-scroll > .dppr-print-root {
            display: block !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active {
            display: block !important;
            visibility: visible !important;
            overflow: visible !important;
            width: 100% !important;
            max-width: 100% !important;
            margin: 0 !important;
            border: none !important;
            box-shadow: none !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .no-print {
            display: none !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-report-header {
            display: block !important;
            padding: 0 0 8px !important;
            border-bottom: 2px solid #bfdbfe !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-header-top {
            min-height: 24px !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-report-label {
            font-size: 14px !important;
            font-weight: 700 !important;
            color: #1e40af !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-company {
            font-size: 18px !important;
            font-weight: 700 !important;
            color: #1e293b !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-report-date {
            font-size: 13px !important;
            font-weight: 600 !important;
            color: #1e293b !important;
            margin-top: 4px !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-cartons-header-bottom {
            margin-top: 6px !important;
            min-height: 18px !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-table {
            width: 100% !important;
            min-width: 0 !important;
            table-layout: fixed !important;
            border-collapse: collapse !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-table th,
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active .dppr-table td {
            font-size: 10.5px !important;
            line-height: 1.25 !important;
            padding: 7px 6px !important;
            min-height: 28px !important;
            white-space: normal !important;
            border: 1px solid #bfdbfe !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active thead tr:first-child th {
            font-size: 11px !important;
            font-weight: 700 !important;
            padding: 8px 6px !important;
            background-color: #dbeafe !important;
            color: #1e40af !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active thead tr:not(:first-child) th {
            font-size: 10.5px !important;
            font-weight: 700 !important;
            background-color: #eff6ff !important;
            color: #1e40af !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active tbody td:nth-child(-n+4),
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active tbody td:nth-last-child(-n+2),
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active tbody tr:last-child td {
            font-weight: 700 !important;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active tbody tr:last-child td {
            background-color: #dbeafe !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active thead {
            display: table-header-group;
          }
          .dppr-print-root .dppr-sw-cartons-card.dppr-cartons-print-active tr {
            page-break-inside: avoid;
            break-inside: avoid;
            height: 28px;
          }
        }
      `}</style>

      {/* Shift-Wise Production & Efficiency Report — sits immediately below
          the Hourly Production Monitor (rendered by the Quality Module above
          this component) and above the Daily Production Performance Report.
          Frontend-only: every figure comes from buildShiftWiseRows over the
          same already-loaded hourly records of the selected date — no extra
          API call, no database or backend change. It shares the card, table
          and scroll classes so the existing print and responsive rules apply
          to it unchanged. */}

      {/* Shift-Wise Production & Efficiency Report
    Frontend-only. Uses existing loaded hourly records.
    No database, backend, API, or calculation changes. */}

      <div
        className="dppr-card dppr-sw-card"
        style={{
          backgroundColor: C.white,
          border: `1px solid ${C.border}`,
          borderRadius: '10px',
          boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
          overflow: 'hidden',
        }}
      >
  <div
    className="dppr-table-scroll dppr-sw-scroll"
    style={{ overflowX: 'auto', overflowY: 'hidden', width: '100%' }}
  >
    <table
      className="dppr-table"
      style={{
        width: '100%',
        borderCollapse: 'collapse',
      }}
    >
      <colgroup>
        <col style={{ width: '20%' }} />
        <col style={{ width: '20%' }} />
        <col style={{ width: '20%' }} />
        <col style={{ width: '20%' }} />
        <col style={{ width: '20%' }} />
      </colgroup>

      <thead>
        {/* Main heading */}
        <tr>
          <th
            colSpan={5}
            style={{
              ...swTh(true, true),
              textAlign: 'center',
              fontWeight: 700,
              borderBottom: `2px solid ${swBorder}`,
            }}
          >
            Shift Efficiency %
          </th>
        </tr>

        {/* Column headings */}
        <tr>
          <th style={swTh()}>
            M/C
          </th>

          <th style={swThBottom()}>
            Shift 1
          </th>

          <th style={swThBottom()}>
            Shift 2
          </th>

          <th style={swThBottom()}>
            Shift 3
          </th>

          <th style={swThBottom(true)}>
            Overall EFF%
          </th>
        </tr>
      </thead>

      <tbody>
        {shiftWiseRows.map((r, i) => (
          <tr
            key={r.machineNo}
            style={{
              backgroundColor:
                i % 2 === 0 ? C.white : '#f8fafc',
              printColorAdjust: 'exact',
            }}
          >
            <td
              style={{
                ...swTd,
                textAlign: 'center',
                fontWeight: 600,
              }}
            >
              {r.machineNo}
            </td>

            {r.efficiency.map((v, s) => (
              <td key={`eff-${s}`} style={swTd}>
                {fmtPctWhole(v)}
              </td>
            ))}

            <td style={{ ...swTdLast, fontWeight: 600 }}>
              {fmtPctWhole(r.overallEff)}
            </td>
          </tr>
        ))}

        {/* Total row — plain average of the machine rows in each shift column,
            over only the machines with a valid value for that column. Overall
            EFF% uses the summed actual ÷ As-Per-Speed ratio of all machines. */}
        <tr
          style={{
            backgroundColor: '#dbeafe',
            fontWeight: 700,
            borderTop: '2px solid #93c5fd',
            printColorAdjust: 'exact',
          }}
        >
          <td
            style={{
              ...swTd,
              textAlign: 'center',
              fontWeight: 700,
              backgroundColor: '#dbeafe',
            }}
          >
            Total
          </td>

          {[0, 1, 2].map((shiftIndex) => {
            const eff = averageActiveEff(
              shiftWiseRows.map((r) => r.efficiency[shiftIndex])
            );

            return (
              <td
                key={`total-shift-${shiftIndex}`}
                style={{
                  ...swTd,
                  fontWeight: 700,
                  backgroundColor: '#dbeafe',
                  borderTop: '2px solid #93c5fd',
                }}
              >
                {fmtPctWhole(eff)}
              </td>
            );
          })}

          <td
            style={{
              ...swTdLast,
              fontWeight: 700,
              backgroundColor: '#dbeafe',
              borderTop: '2px solid #93c5fd',
            }}
          >
            {fmtPctWhole(shiftOverallTotalEff)}
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  {!loading && !loadError && !hasShiftWiseData && (
    <div
      style={{
        padding: '8px 14px',
        fontSize: '12px',
        color: C.textMuted,
        borderTop: `1px solid ${C.border}`,
      }}
    >
      No hourly HPR / Quality production records found for{' '}
      {dateLabel}.
    </div>
  )}
      </div>

      <div
        ref={cartonsPrintAreaRef}
        className="dppr-card dppr-sw-cartons-card dppr-cartons-print-active"
          style={{
            backgroundColor: C.white,
            border: `1px solid ${C.border}`,
            borderRadius: '10px',
            boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
            overflow: 'hidden',
          }}
        >
          {/* One report header for screen, print and Excel. The actions sit at
              the lower right and are stripped from paper/output via no-print. */}
          <div className="dppr-cartons-report-header">
            <div className="dppr-cartons-header-top">
              <div className="dppr-cartons-report-label">Quality Control Department</div>
              <div className="dppr-cartons-company">{WH_F08_COMPANY}</div>
            </div>
            <div className="dppr-cartons-report-date">{whF08DateHeading}</div>
            <div className="dppr-cartons-header-bottom">
              <div className="dppr-cartons-actions no-print">
                <button
                  type="button"
                  onClick={handleCartonsPrint}
                  title="Print the Shift Wise Cartons WH-F-08 report"
                  style={{
                    display: 'flex', alignItems: 'center', gap: '4px', padding: '3px 8px',
                    fontSize: '11px', fontWeight: 500, color: '#1e293b',
                    backgroundColor: '#ffffff', border: '1px solid #d1d5db',
                    borderRadius: '5px', cursor: 'pointer', whiteSpace: 'nowrap',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
                >
                  <Printer className="w-3 h-3" /> Print
                </button>
                <button
                  type="button"
                  onClick={handleCartonsExport}
                  title="Export the Shift Wise Cartons WH-F-08 report as Excel"
                  style={{
                    display: 'flex', alignItems: 'center', gap: '4px', padding: '3px 8px',
                    fontSize: '11px', fontWeight: 500, color: '#1e293b',
                    backgroundColor: '#ffffff', border: '1px solid #d1d5db',
                    borderRadius: '5px', cursor: 'pointer', whiteSpace: 'nowrap',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
                >
                  <Download className="w-3 h-3" /> Export
                </button>
              </div>
            </div>
          </div>

          <div className="dppr-cartons-no-scroll" style={{ width: '100%' }}>
            <table
              className="dppr-table"
              style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}
            >
              <colgroup>
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '16%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '5%' }} />
                <col style={{ width: '5.5%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '5%' }} />
                <col style={{ width: '5.5%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '4.5%' }} />
                <col style={{ width: '5%' }} />
                <col style={{ width: '5.5%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '11%' }} />
              </colgroup>

              <thead>
                {/* Shift groups — identifier columns span both header rows; the
                    3×4 shift columns and 2 totals are unchanged. */}
                <tr>
                  {['M/C', 'Bottle Description'].map((label) => (
                    <th
                      key={`cartons-id-${label}`}
                      rowSpan={2}
                      style={{ ...swThBottom(), fontWeight: 700, textTransform: 'none' }}
                    >
                      {label}
                    </th>
                  ))}

                  {[0, 1, 2].map((shiftIndex) => (
                    <th
                      key={`cartons-shift-${shiftIndex}`}
                      colSpan={4}
                      style={{
                        ...swTh(),
                        fontWeight: 700,
                        borderLeft: '2px solid #93c5fd',
                      }}
                    >
                      Shift {shiftIndex + 1}
                    </th>
                  ))}
                  <th
                    colSpan={2}
                    style={{
                      ...swTh(),
                      fontWeight: 700,
                      borderLeft: '2px solid #93c5fd',
                    }}
                  >
                    Total
                  </th>
                </tr>

                {/* Sub-columns under each shift */}
                <tr>
                  {[0, 1, 2].map((shiftIndex) => (
                    <React.Fragment key={`cartons-shift-head-${shiftIndex}`}>
                      <th
                        style={{
                          ...swThBottom(),
                          fontWeight: 700,
                          borderLeft: '2px solid #93c5fd',
                          lineHeight: 1.12,
                          padding: '6px 4px',
                        }}
                      >
                        {packHeader('Pack Type')}
                      </th>
                      <th style={{ ...swThBottom(), fontWeight: 700, lineHeight: 1.12, padding: '6px 4px' }}>
                        {packHeader('Pack Size')}
                      </th>
                      <th style={{ ...swThBottom(), fontWeight: 700 }}>Cartons</th>
                      <th style={{ ...swThBottom(), fontWeight: 700 }}>Bottles</th>
                    </React.Fragment>
                  ))}
                  <th
                    style={{
                      ...swThBottom(),
                      fontWeight: 700,
                      borderLeft: '2px solid #93c5fd',
                    }}
                  >
                    Cartons
                  </th>
                  <th style={{ ...swThBottom(true), fontWeight: 700, borderRight: 'none' }}>Bottles</th>
                </tr>
              </thead>

              <tbody>
                {shiftWiseCartonsDisplayRows.map((r, i) => (
                  <tr
                    key={`cartons-${r.key}`}
                    style={{
                      backgroundColor: i % 2 === 0 ? C.white : '#f8fafc',
                      printColorAdjust: 'exact',
                    }}
                  >
                    <td style={{ ...swTd, fontWeight: 600 }}>{r.machineNo}</td>
                    <td className="dppr-cartons-bottle-desc" style={{ ...swTd, textAlign: 'left', whiteSpace: 'normal' }}>
                      {r.bottleName || '—'}
                    </td>

                    {r.shifts.map((line, shiftIndex) => (
                      <React.Fragment key={`cartons-${r.key}-${shiftIndex}`}>
                        <td style={{ ...swTd, borderLeft: '2px solid #93c5fd' }}>
                          {line?.packType || '—'}
                        </td>
                        <td style={swTd}>
                          {line && line.packSize > 0 ? fmtUnits(line.packSize) : '—'}
                        </td>
                        <td style={swTd}>{line ? fmtUnits(line.cartons) : '—'}</td>
                        <td style={swTd}>{line ? fmtUnits(line.totalBottles) : '—'}</td>
                      </React.Fragment>
                    ))}
                    <td
                      style={{
                        ...swTd,
                        borderLeft: '2px solid #93c5fd',
                        fontWeight: 600,
                      }}
                    >
                      {r.cartons > 0 ? fmtUnits(r.cartons) : '—'}
                    </td>
                    <td style={{ ...swTdLast, fontWeight: 600 }}>
                      {r.bottles > 0 ? fmtUnits(r.bottles) : '—'}
                    </td>
                  </tr>
                ))}

                {/* Final Total row — shift-wise cartons/bottles plus only the
                    clean grand totals under Total -> Cartons | Bottles. */}
                <tr
                  style={{
                    backgroundColor: '#dbeafe',
                    fontWeight: 700,
                    borderTop: '2px solid #93c5fd',
                    printColorAdjust: 'exact',
                  }}
                >
                  <td
                    colSpan={2}
                    style={{
                      ...swTd,
                      textAlign: 'center',
                      fontWeight: 700,
                      backgroundColor: '#dbeafe',
                      borderTop: '2px solid #93c5fd',
                    }}
                  >
                    TOTAL
                  </td>

                  {shiftWiseCartonsTotals.map((totalCartons, shiftIndex) => (
                    <React.Fragment key={`cartons-total-${shiftIndex}`}>
                      <td
                        style={{
                          ...swTd,
                          fontWeight: 700,
                          backgroundColor: '#dbeafe',
                          borderTop: '2px solid #93c5fd',
                          borderLeft: '2px solid #93c5fd',
                        }}
                      >
                        {''}
                      </td>
                      <td
                        style={{
                          ...swTd,
                          fontWeight: 700,
                          backgroundColor: '#dbeafe',
                          borderTop: '2px solid #93c5fd',
                        }}
                      >
                        {''}
                      </td>
                      <td
                        style={{
                          ...swTd,
                          fontWeight: 700,
                          backgroundColor: '#dbeafe',
                          borderTop: '2px solid #93c5fd',
                        }}
                      >
                        {fmtUnits(totalCartons)}
                      </td>
                      <td
                        style={{
                          ...swTd,
                          fontWeight: 700,
                          backgroundColor: '#dbeafe',
                          borderTop: '2px solid #93c5fd',
                        }}
                      >
                        {fmtUnits(shiftWiseBottlesTotals[shiftIndex])}
                      </td>
                    </React.Fragment>
                  ))}
                  <td
                    style={{
                      ...swTd,
                      fontWeight: 700,
                      backgroundColor: '#dbeafe',
                      borderTop: '2px solid #93c5fd',
                      borderLeft: '2px solid #93c5fd',
                    }}
                  >
                    {fmtUnits(shiftWiseGrandTotalCartons)}
                  </td>
                  <td
                    style={{
                      ...swTdLast,
                      fontWeight: 700,
                      backgroundColor: '#dbeafe',
                      borderTop: '2px solid #93c5fd',
                    }}
                  >
                    {fmtUnits(shiftWiseGrandTotalBottles)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

      <div
        className="dppr-card"
        style={{
          backgroundColor: C.white,
          border: `1px solid ${C.border}`,
          borderRadius: '10px',
          boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
          overflow: 'hidden',
        }}


      >


        {/* Header: title · shared report date (date controls live in the HRP bar above) */}
        <div className="dppr-head-row"



          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '9px 12px',
            backgroundColor: C.headerBg,
            borderBottom: `1px solid ${C.border}`,
          }}
        >


          <div
            style={{
              borderRadius: '4px',
              padding: '5px 12px',
              fontSize: '12.5px',
              fontWeight: 700,
              color: '#1e293b',
              whiteSpace: 'nowrap',
            }}
          >
            DATE :- {dateDd}/{dateMm}/{dateYyyy}
          </div>


          <div style={{ flex: 1, textAlign: 'center' }}>
            <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#1e293b' }}>
              Machine Wise Production and Efficiency
            </h2>
          </div>



          {/* Print — screen only; never part of the printed report. */}
          <div className="no-print dppr-mw-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              onClick={() => setTotalsHidden((hidden) => !hidden)}
              title={totalsHidden ? 'Show machine-wise and Grand Total rows' : 'Hide machine-wise and Grand Total rows'}
              style={{
                display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 12px',
                fontSize: '12.5px', fontWeight: 500, color: '#1e293b', backgroundColor: '#ffffff',
                border: '1px solid #d1d5db', borderRadius: '6px', cursor: 'pointer',
                whiteSpace: 'nowrap', transition: 'background-color 0.15s',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
            >
              {totalsHidden ? 'Show Total' : 'Hide Total'}
            </button>
            <button
              type="button"
              onClick={handlePrint}
              title="Print this report"
              style={{
                display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 12px',
                fontSize: '12.5px', fontWeight: 500, color: '#1e293b', backgroundColor: '#ffffff',
                border: '1px solid #d1d5db', borderRadius: '6px', cursor: 'pointer',
                whiteSpace: 'nowrap', transition: 'background-color 0.15s',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f8fafc'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = '#ffffff'; }}
            >
              <Printer className="w-3.5 h-3.5" /> Print
            </button>
          </div>
        </div>

        {/* Status strip */}
        {loading && (
          <div style={{ padding: '6px 14px', fontSize: '12px', color: C.textMuted, borderBottom: `1px solid ${C.border}` }}>
            Loading HPR / Quality data for {dateLabel}…
          </div>
        )}
        {loadError && (
          <div
            style={{
              margin: '10px 14px 0',
              fontSize: '12px',
              color: '#b91c1c',
              backgroundColor: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '6px',
              padding: '6px 10px',
            }}
          >
            Could not load saved data — {loadError} The report may be out of date.
          </div>
        )}

        {/* Report table */}
        <div className="dppr-table-scroll" style={{ overflowX: 'auto' }}>
          <table className="dppr-table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: '1388px' }}>
            <thead>
              <tr style={{ backgroundColor: C.headerBg }}>
                <th rowSpan={2} style={{ ...thStyle(), width: '54px', borderBottom: `2px solid ${C.border}` }}>M/C</th>
                <th rowSpan={2} style={{ ...thStyle(), width: '150px', borderBottom: `2px solid ${C.border}` }}>Bottle Name</th>
                <th rowSpan={2} style={{ ...thStyle(), width: '74px', borderBottom: `2px solid ${C.border}` }}>Weight</th>
                <th rowSpan={2} style={{ ...thStyle(), width: '74px', borderBottom: `2px solid ${C.border}` }}>Speed</th>
                <th rowSpan={2} style={{ ...thStyle(), width: '64px', borderBottom: `2px solid ${C.border}` }}>MIN</th>
                <th colSpan={2} style={{ ...thStyle(), borderBottom: `1px solid ${C.border}` }}>As Per Speed</th>
                <th colSpan={3} style={{ ...thStyle(), borderBottom: `1px solid ${C.border}` }}>Actual Production</th>
                <th colSpan={2} style={{ ...thStyle(), borderBottom: `1px solid ${C.border}` }}>Actual Total</th>
                <th colSpan={4} style={{ ...thStyle(true), borderBottom: `1px solid ${C.border}` }}>Efficiency %</th>
              </tr>
              <tr style={{ backgroundColor: C.headerBg }}>
                <th style={{ ...thStyle(), width: '98px', borderBottom: `2px solid ${C.border}` }}>Total Units</th>
                <th style={{ ...thStyle(), width: '90px', borderBottom: `2px solid ${C.border}` }}>Total Draw</th>
                <th style={{ ...thStyle(), width: '94px', borderBottom: `2px solid ${C.border}` }}>Shift - I</th>
                <th style={{ ...thStyle(), width: '94px', borderBottom: `2px solid ${C.border}` }}>Shift - II</th>
                <th style={{ ...thStyle(), width: '94px', borderBottom: `2px solid ${C.border}` }}>Shift - III</th>
                <th style={{ ...thStyle(), width: '98px', borderBottom: `2px solid ${C.border}` }}>Units</th>
                <th style={{ ...thStyle(), width: '90px', borderBottom: `2px solid ${C.border}` }}>Draw</th>
                <th style={{ ...thStyle(), width: '76px', borderBottom: `2px solid ${C.border}` }}>Shift - I</th>
                <th style={{ ...thStyle(), width: '76px', borderBottom: `2px solid ${C.border}` }}>Shift - II</th>
                <th style={{ ...thStyle(), width: '76px', borderBottom: `2px solid ${C.border}` }}>Shift - III</th>
                <th style={{ ...thStyle(true), width: '82px', borderBottom: `2px solid ${C.border}` }}>Overall</th>
              </tr>
            </thead>
            <tbody>
              {rows.flatMap((r, idx) => {
                // Row-wise Overall Efficiency — this bottle row's total actual
                // units ÷ its As-Per-Speed total units.
                const rowOverallEff = r.overallEff;
                const row = (
                  <tr
                    key={r.rowKey}
                    className={`dppr-m${r.machineNo}`}
                    style={{ backgroundColor: MACHINE_ROW_BG[r.machineNo] ?? 'transparent', printColorAdjust: 'exact' }}
                  >
                    <td style={{ ...tdMw, fontWeight: 600 }}>{r.machineNo}</td>
                    <td style={{ ...tdMw, textAlign: 'left', whiteSpace: 'normal' }} title={(r.packingName || r.bottleName) || undefined}>
                      {r.packingName || r.bottleName || '—'}
                    </td>
                    <td style={tdMw}>{r.weight > 0 ? fmt1(r.weight) : '—'}</td>
                    <td style={tdMw}>{r.speed > 0 ? fmt1(r.speed) : '—'}</td>
                    <td style={tdMw}>{r.runtimeMinutes > 0 ? r.runtimeMinutes : '—'}</td>
                    <td style={tdMw}>{fmtUnits(r.asPerSpeedUnits)}</td>
                    <td style={tdMw}>{fmt3(r.asPerSpeedDraw)}</td>
                    <td style={tdMw}>{fmtUnits(r.shiftUnits[0])}</td>
                    <td style={tdMw}>{fmtUnits(r.shiftUnits[1])}</td>
                    <td style={tdMw}>{fmtUnits(r.shiftUnits[2])}</td>
                    <td style={{ ...tdMw, fontWeight: 600 }}>{fmtUnits(r.actualUnits)}</td>
                    <td style={tdMw}>{fmt3(r.actualDraw)}</td>
                    <td style={tdMw}>{fmtEff(r.shiftEff[0])}</td>
                    <td style={tdMw}>{fmtEff(r.shiftEff[1])}</td>
                    <td style={tdMw}>{fmtEff(r.shiftEff[2])}</td>
                    <td style={{ ...tdMwLast, fontWeight: 700 }}>{fmtEff(rowOverallEff)}</td>
                  </tr>
                );

                // Machine-wise total row — inserted immediately after the last
                // bottle/job entry of this machine. Hidden by the Hide Total
                // button together with the Grand Total below.
                const lastOfMachine =
                  idx === rows.length - 1 || rows[idx + 1].machineNo !== r.machineNo;
                if (!lastOfMachine || totalsHidden) return [row];

                const mt = machineTotals.get(r.machineNo);
                const totalRow = (
                  <tr
                    key={`machine-total-${r.machineNo}`}
                    className="dppr-total dppr-machine-total"
                    style={{
                      backgroundColor: '#eff6ff',
                      borderTop: '2px solid #bfdbfe',
                      printColorAdjust: 'exact',
                    }}
                  >
                    <td style={{ ...tdMwTotal, textAlign: 'left', whiteSpace: 'normal' }} colSpan={2}>
                      Machine {r.machineNo} Total
                    </td>
                    <td style={tdMwTotal} />
                    <td style={tdMwTotal} />
                    <td style={tdMwTotal}>{mt?.runtimeMinutes ? mt.runtimeMinutes : '—'}</td>
                    <td style={tdMwTotal}>{fmtUnits(mt?.asPerSpeedUnits ?? 0)}</td>
                    <td style={tdMwTotal}>{fmt3(mt?.asPerSpeedDraw ?? 0)}</td>
                    <td style={tdMwTotal}>{fmtUnits(mt?.shiftUnits[0] ?? 0)}</td>
                    <td style={tdMwTotal}>{fmtUnits(mt?.shiftUnits[1] ?? 0)}</td>
                    <td style={tdMwTotal}>{fmtUnits(mt?.shiftUnits[2] ?? 0)}</td>
                    <td style={tdMwTotal}>{fmtUnits(mt?.actualUnits ?? 0)}</td>
                    <td style={tdMwTotal}>{fmt3(mt?.actualDraw ?? 0)}</td>
                    <td style={tdMwTotal}>{fmtEff(mt?.shiftEff[0] ?? null)}</td>
                    <td style={tdMwTotal}>{fmtEff(mt?.shiftEff[1] ?? null)}</td>
                    <td style={tdMwTotal}>{fmtEff(mt?.shiftEff[2] ?? null)}</td>
                    <td style={tdMwTotalLast}>{fmtEff(mt?.overallEff ?? null)}</td>
                  </tr>
                );
                return [
                  row,
                  totalRow,
                  <tr key={`machine-total-space-${r.machineNo}`} aria-hidden="true">
                    <td
                      colSpan={16}
                      style={{
                        padding: 0,
                        border: 'none',
                        height: '6px',
                        lineHeight: 0,
                        fontSize: 0,
                        backgroundColor: 'transparent',
                      }}
                    />
                  </tr>,
                ];
              })}

              {/* Grand Total — production columns still come from the existing
                  Daily report totals (original rows only, never the machine-wise
                  total rows). The Efficiency % cells mirror the SHIFT EFFICIENCY
                  % Total row, without the '%' sign so they match this table's
                  other cells. */}
              {!totalsHidden && (
                <>
                <tr
                  className="dppr-total dppr-grand-total"
                  style={{
                    backgroundColor: '#dbeafe',
                    borderTop: '2px solid #93c5fd',
                    printColorAdjust: 'exact',
                  }}
                >
                  <td style={tdMwTotal} colSpan={2}>Total</td>
                  <td style={tdMwTotal} />
                  <td style={tdMwTotal} />
                  <td style={tdMwTotal}></td>
                  <td style={tdMwTotal}>{fmtUnits(totals.asPerSpeedUnits)}</td>
                  <td style={tdMwTotal}>{fmt3(totals.asPerSpeedDraw)}</td>
                  <td style={tdMwTotal}>{fmtUnits(totals.shiftUnits[0])}</td>
                  <td style={tdMwTotal}>{fmtUnits(totals.shiftUnits[1])}</td>
                  <td style={tdMwTotal}>{fmtUnits(totals.shiftUnits[2])}</td>
                  <td style={tdMwTotal}>{fmtUnits(totals.actualUnits)}</td>
                  <td style={tdMwTotal}>{fmt3(totals.actualDraw)}</td>
                  <td style={tdMwTotal}>
                    {fmtEff(averageActiveEff(shiftWiseRows.map((r) => r.efficiency[0])))}
                  </td>
                  <td style={tdMwTotal}>
                    {fmtEff(averageActiveEff(shiftWiseRows.map((r) => r.efficiency[1])))}
                  </td>
                  <td style={tdMwTotal}>
                    {fmtEff(averageActiveEff(shiftWiseRows.map((r) => r.efficiency[2])))}
                  </td>
                  <td style={tdMwTotalLast}>
                    {fmtEff(shiftOverallTotalEff)}
                  </td>
                </tr>
                <tr key="grand-total-space" aria-hidden="true">
                  <td
                    colSpan={16}
                    style={{
                      padding: 0,
                      border: 'none',
                      height: '6px',
                      lineHeight: 0,
                      fontSize: 0,
                      backgroundColor: 'transparent',
                    }}
                  />
                </tr>
                </>
              )}
            </tbody>
          </table>
        </div>

        {!loading && !loadError && !hasData && (
          <div style={{ padding: '8px 14px', fontSize: '12px', color: C.textMuted, borderTop: `1px solid ${C.border}` }}>
            No hourly HPR / Quality production records found for {dateLabel}.
          </div>
        )}

        {/* Weight Efficiency — displayed in the space between the main report
            table and the Job-wise Production Summary, from the existing
            report totals above: (Actual Total Draw / Total Draw as per
            Speed) × 100, formatted to two decimals. Existing efficiency
            calculations are unchanged. */}
        <div style={{ padding: '12px 14px', textAlign: 'right' }}>
          <span style={{ fontSize: '13.5px', fontWeight: 700, color: '#1e293b' }}>
            Weight Efficiency = {weightEfficiency === null ? '—' : `${weightEfficiency.toFixed(2)}%`}
          </span>
        </div>

        {/* Job-wise production summary — same date filter, same load/refresh,
            same card, printed with the report. One row per machine + Job ID. */}
        <div style={{ marginTop: '4px' }}>
          <div
            style={{
              padding: '9px 12px',
              backgroundColor: '#dbeafe',
              borderTop: '1px solid #bfdbfe',
              borderBottom: '1px solid #bfdbfe',
              color: '#1e40af',
            }}
          >
            <h3 style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#1e40af' }}>
              Job-wise Production Summary
            </h3>
          </div>

          {jobLoadedKey !== dateKey && (
            <div style={{ padding: '8px 14px', fontSize: '12px', color: C.textMuted }}>
              Loading job-wise data for {dateLabel}…
            </div>
          )}

          {jobLoadedKey === dateKey && jobWiseRows.length > 0 && (
            <div className="dppr-table-scroll" style={{ overflowX: 'auto' }}>
              <table className="dppr-table dppr-job-table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: '1280px' }}>
                <thead>
                  <tr>
                    <th rowSpan={2} style={{ ...swThBottom(), fontSize: '12px', width: '64px' }}>M/c</th>
                    <th rowSpan={2} style={{ ...swThBottom(), fontSize: '12px', width: '180px' }}>Bottle Name</th>
                    <th rowSpan={2} style={{ ...swThBottom(), fontSize: '12px', width: '130px' }}>Date of Starting</th>
                    <th
                      colSpan={4}
                      style={{
                        ...swThBottom(),
                        fontSize: '12px',
                        borderLeft: '2px solid #93c5fd',
                        backgroundColor: '#eff6ff',
                      }}
                    >
                      For the Day
                    </th>
                    <th
                      colSpan={4}
                      style={{
                        ...swThBottom(),
                        fontSize: '12px',
                        borderLeft: '2px solid #93c5fd',
                        backgroundColor: '#eff6ff',
                      }}
                    >
                      For the Job
                    </th>
                    <th rowSpan={2} style={{ ...swThBottom(true), fontSize: '12px', width: '140px', borderLeft: '2px solid #93c5fd' }}>Production to Date</th>
                  </tr>
                  <tr>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '62px', borderLeft: '2px solid #93c5fd', lineHeight: 1.12, padding: '6px 4px' }}>
                      {packHeader('Pack Type')}
                    </th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '56px', lineHeight: 1.12, padding: '6px 4px' }}>
                      {packHeader('Pack Size')}
                    </th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '76px' }}>Cartons</th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '88px' }}>Bottles</th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '66px', borderLeft: '2px solid #93c5fd', lineHeight: 1.12, padding: '6px 4px' }}>
                      {packHeader('Pack Type')}
                    </th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '56px', lineHeight: 1.12, padding: '6px 4px' }}>
                      {packHeader('Pack Size')}
                    </th>
                    <th style={{ ...swThBottom(), fontSize: '12px', width: '96px' }}>Cartons</th>
                    <th style={{ ...swThBottom(true), fontSize: '12px', width: '84px' }}>Bottles</th>
                  </tr>
                </thead>
                <tbody>
                  {jobWiseRows.flatMap((r, idx) => {
                    const isLastOfMachine =
                      idx === jobWiseRows.length - 1 || jobWiseRows[idx + 1].machineNo !== r.machineNo;
                    const machineRows = jobWiseRows.filter((row) => row.machineNo === r.machineNo);
                    const dayCartons = machineRows.reduce(
                      (sum, row) => sum + row.todayBreakdown.reduce((s, l) => s + l.cartons, 0), 0
                    );
                    const dayTotal = machineRows.reduce(
                      (sum, row) => sum + row.todayBreakdown.reduce((s, l) => s + l.totalBottles, 0), 0
                    );
                    const overallCartons = machineRows.reduce(
                      (sum, row) => sum + row.overallBreakdown.reduce((s, l) => s + l.cartons, 0), 0
                    );
                    const overallTotal = machineRows.reduce(
                      (sum, row) => sum + row.overallBreakdown.reduce((s, l) => s + l.totalBottles, 0), 0
                    );
                    const machineProductionToDate = machineRows.reduce((sum, row) => {
                      const lines = row.overallBreakdown ?? [];
                      return sum + (lines.length > 0
                        ? lines.reduce((s, line) => s + line.totalBottles, 0)
                        : row.units);
                    }, 0);

                    const overallLines = r.overallBreakdown ?? [];
                    const productionToDate = overallLines.length > 0
                      ? overallLines.reduce((sum, line) => sum + line.totalBottles, 0)
                      : r.units;
                    const overallPackSize = (line: JobPackLine): string => {
                      if (line.packSize > 0) return fmtUnits(line.packSize);
                      if (line.cartons > 0) {
                        const derived = Math.round(line.totalBottles / line.cartons);
                        return derived > 0 ? fmtUnits(derived) : '—';
                      }
                      return '—';
                    };

                    const row = (
                      <tr key={r.key}>
                        <td style={{ ...tdJob, fontWeight: 600 }}>{r.machineNo}</td>
                        <td style={{ ...tdJob, textAlign: 'left', whiteSpace: 'normal' }} title={(r.packingName || r.itemName) || undefined}>
                          {r.packingName || r.itemName || '—'}
                        </td>
                        <td style={tdJob}>{r.dateText}</td>
                        <td style={{ ...tdJobPack, borderLeft: '2px solid #93c5fd' }}>
                          {renderPackStack(r.todayBreakdown, (line) => line.packType)}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.todayBreakdown, (line) =>
                            line.packSize > 0 ? fmtUnits(line.packSize) : '—'
                          )}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.todayBreakdown, (line) => fmtUnits(line.cartons))}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.todayBreakdown, (line) => fmtUnits(line.totalBottles))}
                        </td>
                        <td style={{ ...tdJobPack, borderLeft: '2px solid #93c5fd' }}>
                          {renderPackStack(r.overallBreakdown, (line) => line.packType)}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.overallBreakdown, overallPackSize)}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.overallBreakdown, (line) => fmtUnits(line.cartons))}
                        </td>
                        <td style={tdJobPack}>
                          {renderPackStack(r.overallBreakdown, (line) => fmtUnits(line.totalBottles))}
                        </td>
                        <td style={{ ...tdJob, fontWeight: 600, borderRight: 'none', borderLeft: '2px solid #93c5fd' }}>
                          {fmtUnits(productionToDate)}
                        </td>
                      </tr>
                    );

                    if (!isLastOfMachine) return [row];

                    const totalRowStyle: React.CSSProperties = {
                      ...tdJob,
                      fontWeight: 700,
                      backgroundColor: '#eff6ff',
                      color: '#000000',
                    };
                    return [
                      row,
                      <tr key={`job-total-${r.machineNo}`}>
                        <td colSpan={3} style={{ ...totalRowStyle, textAlign: 'left' }}>Machine {r.machineNo} Total</td>
                        <td style={{ ...totalRowStyle, borderLeft: '2px solid #93c5fd' }}></td>
                        <td style={totalRowStyle}></td>
                        <td style={totalRowStyle}>{fmtUnits(dayCartons)}</td>
                        <td style={totalRowStyle}>{fmtUnits(dayTotal)}</td>
                        <td style={{ ...totalRowStyle, borderLeft: '2px solid #93c5fd' }}></td>
                        <td style={totalRowStyle}></td>
                        <td style={totalRowStyle}>{fmtUnits(overallCartons)}</td>
                        <td style={totalRowStyle}>{fmtUnits(overallTotal)}</td>
                        <td style={{ ...totalRowStyle, borderRight: 'none', borderLeft: '2px solid #93c5fd' }}>{fmtUnits(machineProductionToDate)}</td>
                      </tr>,
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!loading && !loadError && jobLoadedKey === dateKey && jobWiseRows.length === 0 && (
            <div style={{ padding: '8px 14px', fontSize: '12px', color: C.textMuted, borderTop: `1px solid ${C.border}` }}>
              No job records found for {dateLabel}.
            </div>
          )}
        </div>
      </div>

    </div>
  );
});

QualityReport.displayName = 'QualityReport';

export default QualityReport;