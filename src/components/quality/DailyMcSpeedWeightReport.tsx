/**
 * DailyMcSpeedWeightReport.tsx — Daily M/C Speed and Weight Report (frontend only).
 *
 * Hour-wise report for ONE selected production day: hourly rows from 8:00 AM
 * through 7:00 AM, with the average Speed and average Weight of each hour for
 * every machine, plus a daily-average footer per machine/job column.
 *
 * All figures are calculated inside this file from the Quality Module's hourly
 * records fetched through the existing qualityRepository
 * (GET /api/production/quality/daily/?date=). No new table, no change to the
 * Quality Module, production calculations, shift logic, job logic or save flow
 * — this is a read-only representation of existing data.
 *
 * Job changes are handled exactly like the existing All Machine Monthly Report
 * (AllMachineReport.tsx): each machine's day is split into continuous
 * same-bottle runs and every run gets its own Weight/Speed column group, so a
 * mid-day job change appears as a separate column group with its own hourly
 * values and its own daily average.
 */
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useERP } from '../../context/ERPContext';
import {
  qualityRepository,
  QualityDayHourly,
  QualityHourlyEntry,
  hasMeaningfulData,
} from '../../services/qualityRepository';
import { getGobCountFromDB } from '../../utils/calculations';
import { getReportHeaderLines } from '../../utils/reportHeader';

export type DailyMcSpeedWeightReportHandle = { exportCsv: () => void };

const MACHINE_NOS = [1, 2, 3, 4];

/** Canonical production-day order (9 AM → 8 AM) — used for run detection only. */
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

/** Display order for this report: 8:00 AM → 7:00 AM (same 24 labels, rotated). */
const DISPLAY_TIMES: { time: string; shift_id: number }[] = [
  ...PRODUCTION_TIMES.slice(-1),
  ...PRODUCTION_TIMES.slice(0, -1),
];

const EMPTY_DAY: QualityDayHourly = {};

const C = {
  border: '#e2e8f0',
  headerBg: '#dbeafe',
  headerText: '#1e3a8a',
  textMain: '#1e293b',
  textMuted: '#64748b',
  white: '#ffffff',
};

const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toDisplay = (d: Date) => `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;

/**
 * Applicable weight of one hourly record — stored weight_avg when present,
 * otherwise the same F/M/R average the Quality Module computes from the
 * machine's gob type. Mirrors AllMachineReport.hourlyWeight exactly.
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

const hourlySpeed = (e: QualityHourlyEntry | undefined): number | null => {
  if (!e) return null;
  const s = parseFloat(e.speed_per_min);
  return Number.isFinite(s) && s > 0 ? s : null;
};

const machineGob = (
  machineNo: number,
  machines: { code: string; gobCount: number }[]
): number => {
  const code = `MAC-${String(machineNo).padStart(2, '0')}`;
  const fromErp = machines.find((m) => m.code === code)?.gobCount;
  if (fromErp && fromErp > 0) return fromErp;
  return getGobCountFromDB(machineNo);
};

const bottleNameFor = (bottleId: string, bottles: { id: string; name: string }[]): string => {
  const id = String(bottleId ?? '').trim();
  if (!id) return '';
  const hit = bottles.find((b) => String(b.id ?? '').trim() === id);
  return hit?.name?.trim() || id;
};

// ─── Machine + bottle/job runs (identical to AllMachineReport) ──────────────
const entryBottle = (e: QualityHourlyEntry | undefined): string => String(e?.bottle_id ?? '').trim();
const entryJob = (e: QualityHourlyEntry | undefined): string => String(e?.job_id ?? '').trim();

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

/** Actual production duration in hours of one key: (own − previous) / 60, else 1. */
const durationHoursForReportKey = (orderedKeys: string[], key: string): number => {
  const idx = orderedKeys.indexOf(key);
  if (idx <= 0) return 1;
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

/** "2:00 PM" + "2:30 PM" → "2:00–2:30 PM" (suffix collapsed when shared). */
const formatSplitRangeLabel = (parent: string, split: string): string => {
  const pm = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(parent);
  const sm = /^\s*(\d{1,2}:\d{2})\s*([AaPp][Mm])\s*$/.exec(split);
  if (!pm || !sm) return split;
  if (pm[2].toUpperCase() === sm[2].toUpperCase()) {
    return `${pm[1]}–${sm[1]} ${sm[2].toUpperCase()}`;
  }
  return `${pm[1]} ${pm[2].toUpperCase()}–${sm[1]} ${sm[2].toUpperCase()}`;
};

interface HourPoint {
  slot: { time: string; shift_id: number };
  entry: QualityHourlyEntry;
  /** Actual production duration in hours (1 for hourly rows, fractional for split segments). */
  durationHours: number;
}

interface JobRun {
  machineNo: number;
  runIndex: number;
  bottleId: string;
  jobId: string;
  runKey: string;
  points: HourPoint[];
}

const runKeysFor = (points: HourPoint[]): string[] => {
  const keys = points.map((p) => {
    const bottle = entryBottle(p.entry);
    return bottle ? `b:${bottle}` : '';
  });
  let inherited = '';
  for (let i = 0; i < keys.length; i++) {
    if (keys[i]) inherited = keys[i];
    else keys[i] = inherited;
  }
  inherited = '';
  for (let i = keys.length - 1; i >= 0; i--) {
    if (keys[i]) inherited = keys[i];
    else keys[i] = inherited;
  }
  return keys;
};

/** One column group per continuous same-bottle run — same split as AllMachineReport. */
const splitMachineRuns = (
  machineNo: number,
  byTime: Record<string, QualityHourlyEntry>
): JobRun[] => {
  const ordered = getReportOrderedKeys(byTime);
  const points: HourPoint[] = [];
  for (const key of ordered) {
    const entry = byTime[key];
    if (!hasMeaningfulData(entry)) continue;
    points.push({
      slot: { time: key, shift_id: shiftIdForReportKey(key) },
      entry: entry as QualityHourlyEntry,
      durationHours: durationHoursForReportKey(ordered, key),
    });
  }
  if (points.length === 0) {
    return [{ machineNo, runIndex: 0, bottleId: '', jobId: '', runKey: '', points: [] }];
  }
  const keys = runKeysFor(points);
  const runs: JobRun[] = [];
  let currentKey: string | null = null;
  for (let i = 0; i < points.length; i++) {
    if (runs.length === 0 || keys[i] !== currentKey) {
      currentKey = keys[i];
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

const fmt1 = (n: number) => n.toFixed(1);

interface RunColumn {
  key: string;
  machineNo: number;
  bottleId: string;
  jobId: string;
  bottleName: string;
  /** Hours (production-day order) belonging to this run. */
  times: Set<string>;
  avgWeight: number | null;
  avgSpeed: number | null;
}

/**
 * Read-only hour-wise report for the selected production day. `date` is owned
 * by the Quality Module's Hourly Production Monitor controls; this report owns
 * no date state and renders no date buttons of its own.
 */
export const DailyMcSpeedWeightReport = forwardRef<DailyMcSpeedWeightReportHandle, { date: Date }>(({ date }, ref) => {
  const { machines, bottles } = useERP();
  const [hourly, setHourly] = useState<QualityDayHourly>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const requestRef = useRef(0);

  const dateKey = toIso(date);
  const dateLabel = toDisplay(date);
  const reportHeader = useMemo(() => getReportHeaderLines(dateKey), [dateKey]);

  const loadDay = useCallback(async (targetKey: string) => {
    const token = (requestRef.current += 1);
    setLoading(true);
    try {
      const { hourly: day, ok, error } = await qualityRepository.load(targetKey);
      if (token !== requestRef.current) return;
      setLoading(false);
      if (ok === false) {
        setLoadError(error || 'Could not load saved data.');
        setLoadedKey(targetKey);
        setHourly({});
        return;
      }
      setLoadError('');
      setLoadedKey(targetKey);
      setHourly(day ?? {});
    } catch (err) {
      if (token !== requestRef.current) return;
      setLoading(false);
      setLoadError(err instanceof Error && err.message ? err.message : 'Could not load saved data.');
      setLoadedKey(targetKey);
      setHourly({});
    }
  }, []);

  useEffect(() => {
    void loadDay(dateKey);
    return () => {
      requestRef.current += 1;
    };
  }, [dateKey, loadDay]);

  const dayHourly: QualityDayHourly = loadedKey === dateKey ? hourly : EMPTY_DAY;

  const columns = useMemo<RunColumn[]>(() => {
    type RunColumnWithStart = RunColumn & { startMinute: number; machineOrder: number };
    const out: RunColumnWithStart[] = [];
    for (const machineNo of MACHINE_NOS) {
      const gob = machineGob(machineNo, machines);
      const byTime = dayHourly[String(machineNo)] ?? {};
      for (const run of splitMachineRuns(machineNo, byTime)) {
        let wSum = 0;
        let wCount = 0;
        let sSum = 0;
        let sCount = 0;
        const times = new Set<string>();
        let startMinute = Number.POSITIVE_INFINITY;
        for (const { slot, entry, durationHours } of run.points) {
          times.add(slot.time);
          const t = toReportTimelineMinutes(slot.time);
          if (t !== null && t < startMinute) startMinute = t;
          const w = hourlyWeight(entry, gob);
          if (w !== null) {
            wSum += w * durationHours;
            wCount += durationHours;
          }
          const s = hourlySpeed(entry);
          if (s !== null) {
            sSum += s * durationHours;
            sCount += durationHours;
          }
        }
        out.push({
          key: `${machineNo}-${run.runIndex}-${run.runKey || 'empty'}`,
          machineNo,
          bottleId: run.bottleId,
          jobId: run.jobId,
          bottleName: bottleNameFor(run.bottleId, bottles),
          times,
          avgWeight: wCount > 0 ? wSum / wCount : null,
          avgSpeed: sCount > 0 ? sSum / sCount : null,
          startMinute,
          machineOrder: machineNo,
        });
      }
    }
    out.sort((a, b) => {
      if (a.startMinute !== b.startMinute) return a.startMinute - b.startMinute;
      if (a.machineOrder !== b.machineOrder) return a.machineOrder - b.machineOrder;
      return a.key.localeCompare(b.key);
    });
    return out.map(({ startMinute: _s, machineOrder: _m, ...col }) => col);
  }, [dayHourly, machines, bottles]);

  const gobByMachine = useMemo(() => {
    const m: Record<number, number> = {};
    for (const n of MACHINE_NOS) m[n] = machineGob(n, machines);
    return m;
  }, [machines]);

  const hasData = columns.some((c) => c.times.size > 0);

  const gridRows = useMemo<{ key: string; label: string }[]>(() => {
    const splitKeys = new Set<string>();
    for (const n of MACHINE_NOS) {
      const byTime = dayHourly[String(n)] ?? {};
      for (const k of Object.keys(byTime)) {
        if (!DISPLAY_TIMES.some((s) => s.time === k) && parseReportLabelToMinutes(k) !== null) {
          splitKeys.add(k);
        }
      }
    }
    if (splitKeys.size === 0) return DISPLAY_TIMES.map((s) => ({ key: s.time, label: s.time }));
    const toDisplayMinutes = (label: string): number | null => {
      const mins = parseReportLabelToMinutes(label);
      if (mins === null) return null;
      const eightAM = 8 * 60;
      return mins < eightAM ? mins + 24 * 60 - eightAM : mins - eightAM;
    };
    const all = [...DISPLAY_TIMES.map((s) => s.time), ...splitKeys];
    all.sort((a, b) => {
      const ta = toDisplayMinutes(a);
      const tb = toDisplayMinutes(b);
      if (ta === null && tb === null) return a.localeCompare(b);
      if (ta === null) return 1;
      if (tb === null) return -1;
      return ta - tb;
    });
    return all.map((key, i) => ({
      key,
      label: splitKeys.has(key) && i > 0 ? formatSplitRangeLabel(all[i - 1], key) : key,
    }));
  }, [dayHourly]);

  // A4 Landscape fit-to-width Excel (.xlsx) export matching the exact hourly
  // Speed & Weight values and grouped Machine / Bottle / Weight & Speed layout.
  const handleExportExcel = useCallback(async () => {
    if (loading) {
      toast.error('Speed & Weight data is still loading. Please try again in a moment.');
      return;
    }
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet(`Speed Weight ${dateKey}`);
      worksheet.views = [{ showGridLines: false }];

      const colCount = 1 + columns.length * 2;
      worksheet.getColumn(1).width = 14;
      for (let i = 0; i < columns.length; i++) {
        worksheet.getColumn(2 + i * 2).width = 12;
        worksheet.getColumn(3 + i * 2).width = 12;
      }

      const HEADER_FILL = 'FF1E293B';
      const SUBHEADER_FILL = 'FFF1F5F9';
      const SUMMARY_FILL = 'FFF0F4FA';
      const BORDER_COLOR = 'FFCBD5E1';

      const applyBorder = (cell: any) => {
        cell.border = {
          top: { style: 'thin', color: { argb: BORDER_COLOR } },
          left: { style: 'thin', color: { argb: BORDER_COLOR } },
          bottom: { style: 'thin', color: { argb: BORDER_COLOR } },
          right: { style: 'thin', color: { argb: BORDER_COLOR } },
        };
      };

      let rowNum = 1;

      // Title row
      worksheet.getRow(rowNum).getCell(1).value = reportHeader.company;
      worksheet.mergeCells(rowNum, 1, rowNum, colCount);
      const r1 = worksheet.getRow(rowNum);
      r1.height = 26;
      r1.getCell(1).font = { bold: true, size: 14, color: { argb: 'FF1E293B' } };
      r1.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      rowNum++;

      // Subtitle row (Date + Report title)
      worksheet.getRow(rowNum).getCell(1).value = `Date: ${dateLabel} — Daily M/C Speed and Weight Report`;
      worksheet.mergeCells(rowNum, 1, rowNum, colCount);
      const r2 = worksheet.getRow(rowNum);
      r2.height = 20;
      r2.getCell(1).font = { bold: true, size: 10.5, color: { argb: 'FF1E293B' } };
      r2.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      rowNum++;

      // Row 1: TIME | MACHINE N (colSpan 2)
      const h1 = worksheet.getRow(rowNum);
      h1.height = 18;
      h1.getCell(1).value = 'TIME';
      worksheet.mergeCells(rowNum, 1, rowNum + 2, 1);
      columns.forEach((c, idx) => {
        const startCol = 2 + idx * 2;
        h1.getCell(startCol).value = `MACHINE ${c.machineNo}`;
        worksheet.mergeCells(rowNum, startCol, rowNum, startCol + 1);
      });
      for (let c = 1; c <= colCount; c++) {
        const cell = h1.getCell(c);
        cell.font = { bold: true, size: 8.5, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        applyBorder(cell);
      }
      rowNum++;

      // Row 2: Bottle / Job label per run
      const h2 = worksheet.getRow(rowNum);
      h2.height = 18;
      h2.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      applyBorder(h2.getCell(1));
      columns.forEach((c, idx) => {
        const startCol = 2 + idx * 2;
        const jobText = `${c.bottleName || '—'}${c.jobId ? ` (${c.jobId})` : ''}`;
        h2.getCell(startCol).value = jobText;
        worksheet.mergeCells(rowNum, startCol, rowNum, startCol + 1);
        for (let offset = 0; offset < 2; offset++) {
          const cell = h2.getCell(startCol + offset);
          cell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBHEADER_FILL } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          applyBorder(cell);
        }
      });
      rowNum++;

      // Row 3: WEIGHT | SPEED
      const h3 = worksheet.getRow(rowNum);
      h3.height = 16;
      h3.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      applyBorder(h3.getCell(1));
      columns.forEach((_, idx) => {
        const startCol = 2 + idx * 2;
        ['WEIGHT', 'SPEED'].forEach((subLabel, offset) => {
          const cell = h3.getCell(startCol + offset);
          cell.value = subLabel;
          cell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBHEADER_FILL } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(cell);
        });
      });
      rowNum++;

      // Hourly rows
      for (const row of gridRows) {
        const excelRow = worksheet.getRow(rowNum);
        excelRow.height = 16;

        const timeCell = excelRow.getCell(1);
        timeCell.value = row.label;
        timeCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        timeCell.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(timeCell);

        columns.forEach((c, idx) => {
          const startCol = 2 + idx * 2;
          const inRun = c.times.has(row.key);
          const entry = inRun ? dayHourly[String(c.machineNo)]?.[row.key] : undefined;
          const w = inRun ? hourlyWeight(entry, gobByMachine[c.machineNo]) : null;
          const s = inRun ? hourlySpeed(entry) : null;

          const wCell = excelRow.getCell(startCol);
          wCell.value = w !== null ? Number(fmt1(w)) : '—';
          if (typeof wCell.value === 'number') wCell.numFmt = '0.0';
          wCell.font = { size: 8, color: { argb: 'FF1E293B' } };
          wCell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(wCell);

          const sCell = excelRow.getCell(startCol + 1);
          sCell.value = s !== null ? Number(fmt1(s)) : '—';
          if (typeof sCell.value === 'number') sCell.numFmt = '0.0';
          sCell.font = { size: 8, color: { argb: 'FF1E293B' } };
          sCell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(sCell);
        });

        rowNum++;
      }

      // Daily Avg footer row
      const avgRow = worksheet.getRow(rowNum);
      avgRow.height = 18;

      const avgLabel = avgRow.getCell(1);
      avgLabel.value = 'Daily Avg';
      avgLabel.font = { bold: true, size: 8.5, color: { argb: 'FF1E293B' } };
      avgLabel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
      avgLabel.alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorder(avgLabel);

      columns.forEach((c, idx) => {
        const startCol = 2 + idx * 2;

        const avgW = avgRow.getCell(startCol);
        avgW.value = c.avgWeight !== null ? Number(fmt1(c.avgWeight)) : '—';
        if (typeof avgW.value === 'number') avgW.numFmt = '0.0';
        avgW.font = { bold: true, size: 8.5, color: { argb: 'FF1E293B' } };
        avgW.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        avgW.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(avgW);

        const avgS = avgRow.getCell(startCol + 1);
        avgS.value = c.avgSpeed !== null ? Number(fmt1(c.avgSpeed)) : '—';
        if (typeof avgS.value === 'number') avgS.numFmt = '0.0';
        avgS.font = { bold: true, size: 8.5, color: { argb: 'FF1E293B' } };
        avgS.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        avgS.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(avgS);
      });

      // A4 landscape fit-to-width print setup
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

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Daily_MC_Speed_Weight_Report_${dateKey}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported Daily M/C Speed & Weight Report — ${dateLabel} to Excel`);
    } catch (err) {
      console.error(err);
      toast.error('Failed to export Speed & Weight Excel. Please try again.');
    }
  }, [loading, columns, gridRows, dayHourly, gobByMachine, dateKey, dateLabel, reportHeader]);

  useImperativeHandle(ref, () => ({ exportCsv: handleExportExcel }), [handleExportExcel]);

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
    fontWeight: 600,
    color: C.textMain,
    textAlign: 'center',
    whiteSpace: 'nowrap',
  };
  const tdLast: React.CSSProperties = { ...td, borderRight: 'none' };

  const DSWR_HEAD_ROW1_H = 31;
  const DSWR_HEAD_ROW2_H = 29;
  const DSWR_HEAD_ROW2_TOP = DSWR_HEAD_ROW1_H - 1;
  const DSWR_HEAD_ROW3_TOP = DSWR_HEAD_ROW2_TOP + DSWR_HEAD_ROW2_H - 1;
  const stickyThStyle = (top: number, last = false): React.CSSProperties => ({
    ...thStyle(last),
    position: 'sticky',
    top,
    zIndex: 20,
    backgroundColor: C.headerBg,
  });

  return (
    <div className="dswr-print-root" style={{ marginTop: '4px' }}>
      <style>{`
        .dswr-table tbody tr:hover td { background-color: #f8fafc; }
        .dswr-table tbody tr.dswr-total:hover td { background-color: #f0f4fa; }
        @media print {
          @page { size: A4 landscape; margin: 5mm 6mm; }
          .dswr-print-root { margin-top: 0 !important; }
          .dswr-print-root .dswr-card { border: none !important; border-radius: 0 !important; box-shadow: none !important; overflow: visible !important; }
          .dswr-print-root .dswr-table-scroll { overflow: visible !important; }
          .dswr-print-root .dswr-table { width: 100% !important; min-width: 0 !important; table-layout: fixed !important; border-collapse: collapse !important; }
          .dswr-print-root .dswr-table th,
          .dswr-print-root .dswr-table td { padding: 1px 2px !important; font-size: 6.5px !important; line-height: 1.1 !important; white-space: nowrap !important; }
          .dswr-print-root .dswr-table thead { display: table-header-group; }
          .dswr-print-root .dswr-table thead.qm-sticky-head th { position: static !important; }
          .dswr-print-root .dswr-table tr { page-break-inside: avoid; break-inside: avoid; }
          .dswr-print-root .dswr-screen-meta { display: none !important; }
          .dswr-print-root .dswr-print-meta { display: none !important; }
        }
      `}</style>

      <div
        className="dswr-card"
        style={{
          backgroundColor: C.white,
          border: `1px solid ${C.border}`,
          borderRadius: '10px',
          boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
          overflow: 'clip',
        }}
      >
        <div
          className="dswr-screen-meta"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '9px 12px',
            backgroundColor: C.headerBg,
            borderBottom: `1px solid ${C.border}`,
          }}
        >
          <div style={{ fontSize: '12px', fontWeight: 600, color: C.textMuted, whiteSpace: 'nowrap' }}>
            Date: <span style={{ color: C.textMain }}>{dateLabel}</span>
          </div>
          <h2 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#1e293b', textAlign: 'center' }}>
            Daily M/C Speed and Weight Report
          </h2>
          <div style={{ fontSize: '11px', color: C.textMuted, whiteSpace: 'nowrap' }}>
            {hasData ? `${columns.length} run column${columns.length === 1 ? '' : 's'}` : 'No data'}
          </div>
        </div>

        <div className="dswr-print-meta" style={{ display: 'none', padding: '4px 6px 6px', borderBottom: `1px solid ${C.border}`, textAlign: 'center' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#1e293b' }}>Daily M/C Speed and Weight Report</div>
          <div style={{ fontSize: '9px', color: '#64748b', marginTop: '2px' }}>Date: {dateLabel}</div>
        </div>

        {loading && (
          <div style={{ padding: '6px 14px', fontSize: '12px', color: C.textMuted, borderBottom: `1px solid ${C.border}` }}>
            Loading speed and weight data for {dateLabel}…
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

        <div
          className="dswr-table-scroll"
          style={{
            minWidth: 0,
            width: '100%',
            maxWidth: '100%',
            overflowX: 'auto',
            overflowY: 'hidden',
            boxSizing: 'border-box',
          }}
        >
          <table className="dswr-table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: `${120 + columns.length * 130}px` }}>
            <thead className="qm-sticky-head">
              <tr style={{ backgroundColor: C.headerBg, height: DSWR_HEAD_ROW1_H }}>
                <th rowSpan={3} style={{ ...stickyThStyle(0), width: '90px', borderBottom: `2px solid ${C.border}` }}>Time</th>
                {columns.map((c, i) => (
                  <th key={c.key} colSpan={2} style={{ ...(i === columns.length - 1 ? stickyThStyle(0, true) : stickyThStyle(0)), borderBottom: `1px solid ${C.border}` }}>
                    Machine {c.machineNo}
                  </th>
                ))}
              </tr>
              <tr style={{ backgroundColor: C.headerBg, height: DSWR_HEAD_ROW2_H }}>
                {columns.map((c, i) => {
                  const last = i === columns.length - 1;
                  return (
                    <th
                      key={c.key}
                      colSpan={2}
                      title={c.bottleName || undefined}
                      style={{
                        ...(last ? stickyThStyle(DSWR_HEAD_ROW2_TOP, true) : stickyThStyle(DSWR_HEAD_ROW2_TOP)),
                        borderBottom: `1px solid ${C.border}`,
                        fontSize: '10.5px',
                        textTransform: 'none',
                        letterSpacing: '0',
                        maxWidth: '260px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {c.bottleName || '—'}
                      {c.jobId ? <span style={{ color: C.textMuted, fontWeight: 400 }}> ({c.jobId})</span> : null}
                    </th>
                  );
                })}
              </tr>
              <tr style={{ backgroundColor: C.headerBg }}>
                {columns.map((c, i) => (
                  <React.Fragment key={c.key}>
                    <th style={{ ...stickyThStyle(DSWR_HEAD_ROW3_TOP), width: '65px', borderBottom: `2px solid ${C.border}` }}>Weight</th>
                    <th style={{ ...(i === columns.length - 1 ? stickyThStyle(DSWR_HEAD_ROW3_TOP, true) : stickyThStyle(DSWR_HEAD_ROW3_TOP)), width: '65px', borderBottom: `2px solid ${C.border}` }}>Speed</th>
                  </React.Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {gridRows.map((row) => {
                const byTimeCache: Record<string, QualityHourlyEntry | undefined> = {};
                for (const n of MACHINE_NOS) {
                  byTimeCache[String(n)] = dayHourly[String(n)]?.[row.key];
                }
                return (
                  <tr key={row.key}>
                    <td style={{ ...td, fontWeight: 600 }}>{row.label}</td>
                    {columns.map((c, i) => {
                      const isLastCol = i === columns.length - 1;
                      const inRun = c.times.has(row.key);
                      const entry = inRun ? byTimeCache[String(c.machineNo)] : undefined;
                      const w = inRun ? hourlyWeight(entry, gobByMachine[c.machineNo]) : null;
                      const s = inRun ? hourlySpeed(entry) : null;
                      return (
                        <React.Fragment key={c.key}>
                          <td style={td}>{w !== null ? fmt1(w) : '—'}</td>
                          <td style={isLastCol ? tdLast : td}>{s !== null ? fmt1(s) : '—'}</td>
                        </React.Fragment>
                      );
                    })}
                  </tr>
                );
              })}
              <tr className="dswr-total" style={{ backgroundColor: '#f0f4fa', borderTop: `2px solid ${C.border}` }}>
                <td style={{ ...td, fontWeight: 700 }}>Daily Avg</td>
                {columns.map((c, i) => {
                  const isLastCol = i === columns.length - 1;
                  return (
                    <React.Fragment key={c.key}>
                      <td style={{ ...td, fontWeight: 700 }}>{c.avgWeight !== null ? fmt1(c.avgWeight) : '—'}</td>
                      <td style={{ ...(isLastCol ? tdLast : td), fontWeight: 700 }}>{c.avgSpeed !== null ? fmt1(c.avgSpeed) : '—'}</td>
                    </React.Fragment>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>

        {!loading && !loadError && !hasData && (
          <div style={{ padding: '8px 14px', fontSize: '12px', color: C.textMuted, borderTop: `1px solid ${C.border}` }}>
            No hourly speed / weight records found for {dateLabel}.
          </div>
        )}
      </div>
    </div>
  );
});

DailyMcSpeedWeightReport.displayName = 'DailyMcSpeedWeightReport';

export default DailyMcSpeedWeightReport;