/**
 * AllMachineReport.tsx — Monthly All-Machine Production Performance Report.
 *
 * Shows a date-wise side-by-side comparison of all four machines for the
 * selected month. All calculations reuse the same logic and data sources as
 * the existing Daily Production Performance Report (QualityReport).
 */
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useERP } from '../../context/ERPContext';
import {
  qualityRepository,
  QualityDayHourly,
  QualityHourlyEntry,
  hasMeaningfulData,
} from '../../services/qualityRepository';
import { getGobCountFromDB, calculateTheoreticalBottles } from '../../utils/calculations';
import {
  buildLayerOutTimeline,
  buildProductionTimeline,
  layerOutInputsFromSavedPeriods,
} from '../../utils/layerOutTimeline';
import { getReportHeaderLines } from '../../utils/reportHeader';

const MACHINE_NOS = [1, 2, 3, 4];
const MAX_ROWS = 35;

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

const parseNum = (v?: string | null): number => {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

const packagingBottles = (
  packSizeRaw?: string | null,
  cartonsRaw?: string | null
): number | null => {
  const cartons = parseInt(cartonsRaw ?? '', 10);
  if (Number.isFinite(cartons) && cartons === 0) return 0;
  const packSize = parseInt(packSizeRaw ?? '', 10);
  if (Number.isFinite(packSize) && packSize > 0 && Number.isFinite(cartons) && cartons >= 0) {
    return packSize * cartons;
  }
  return null;
};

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

/**
 * Actual production duration in hours of one key: (own − previous) / 60, else 1.
 * Uses actual period_start/period_end when present, otherwise the ordering-derived
 * position. Supports split entries of any duration without missing or double-counting.
 */
const durationHoursForReportKey = (
  orderedKeys: string[],
  key: string,
  slots?: Record<string, { startMinutes: number; endMinutes: number; durationMinutes?: number }>
): number => {
  const idx = orderedKeys.indexOf(key);
  if (idx <= 0) {
    if (slots && key in slots) {
      const s = slots[key];
      if (s && s.endMinutes != null && s.startMinutes != null) {
        const d = (s.endMinutes - s.startMinutes) / 60;
        if (d > 0) return d;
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

interface JobRun {
  machineNo: number;
  runIndex: number;
  bottleId: string;
  jobId: string;
  runKey: string;
  points: HourPoint[];
}

/**
 * Run identity mirrors QualityReport: bottle identity + speed identity.
 * Speed changes split runs because expected production depends on speed.
 * Missing bottle/speed inherit from adjacent records so partial rows don't break runs.
 */
const runKeysFor = (points: HourPoint[]): string[] => {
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

const splitMachineRuns = (
  machineNo: number,
  byTime: Record<string, QualityHourlyEntry>,
  timelineSlots?: Record<string, { startMinutes: number; endMinutes: number }>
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

const fmt3 = (n: number) => n.toFixed(3);
const fmtEff = (n: number | null) => (n === null ? '' : n.toFixed(1));

interface JobDisplay {
  bottleName: string;
  avgSpeed: number;
}

interface MachineDayData {
  machineNo: number;
  jobs: JobDisplay[];
  draw: number;
  finish: number;
  percent: number | null;
}

interface DayRow {
  date: Date;
  dateKey: string;
  dateLabel: string;
  machines: MachineDayData[];
  totalDraw: number;
  totalFinish: number;
  totalPercent: number | null;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export type AllMachineReportHandle = { exportCsv: () => void };
type Props = { date: Date; monthValue?: string };

export const AllMachineReport = forwardRef<AllMachineReportHandle, Props>(({ date, monthValue }, ref) => {
  const { machines, bottles } = useERP();
  const [dayData, setDayData] = useState<Record<string, QualityDayHourly>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const fallbackMonth = `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
  const activeMonth = monthValue && /^\d{4}-\d{2}$/.test(monthValue) ? monthValue : fallbackMonth;
  const [selectedYear, selectedMonth] = useMemo(() => {
    const [y, m] = activeMonth.split('-').map(Number);
    return [y || date.getFullYear(), (m || (date.getMonth() + 1)) - 1] as const;
  }, [activeMonth, date]);

  const dateRange = useMemo(() => {
    const start = new Date(selectedYear, selectedMonth, 1);
    const end = new Date(selectedYear, selectedMonth + 1, 0);
    const dates: Date[] = [];
    const current = new Date(start);
    while (current <= end) {
      dates.push(new Date(current));
      current.setDate(current.getDate() + 1);
    }
    return dates;
  }, [selectedMonth, selectedYear]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const keys = dateRange.map(toIso);
    Promise.all(keys.map((key) => qualityRepository.load(key)))
      .then((results) => {
        if (cancelled) return;
        const data: Record<string, QualityDayHourly> = {};
        const failures: string[] = [];
        keys.forEach((key, i) => {
          data[key] = results[i].hourly;
          if (results[i].ok === false && results[i].error) {
            failures.push(results[i].error!);
          }
        });
        setDayData(data);
        if (failures.length > 0 && failures.length === keys.length) {
          setError(failures[0]);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load data');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dateRange]);

  const allRows = useMemo<DayRow[]>(() => {
    return dateRange.map((d) => {
      const key = toIso(d);
      const dayHourly = dayData[key] ?? {};

      const machineDataList = MACHINE_NOS.map((machineNo) => {
        const gob = machineGob(machineNo, machines);
        const byTime = dayHourly[String(machineNo)] ?? {};
        const orderedKeys = getReportOrderedKeys(byTime);

        // Timeline logic aligned with QualityReport.tsx (Machine Wise Production and Efficiency):
        // - rebuild Lehr Out / packing timeline from saved period_start/period_end
        // - respect carry-in from previous day end into first row
        // - build Production Timeline (packing shifted back by Lehr Out) for run MINUTES
        const { perShift } = layerOutInputsFromSavedPeriods(byTime, orderedKeys);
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
        const timelineSlotsByKey: Record<string, { startMinutes: number; endMinutes: number }> = {};
        for (const [k, slot] of Object.entries(timelineSlots)) {
          timelineSlotsByKey[k] = { startMinutes: slot.startMinutes, endMinutes: slot.endMinutes };
        }

        const shiftIdxByKey: Record<string, number> = {};
        for (const k of orderedKeys) shiftIdxByKey[k] = Math.max(0, shiftIdForReportKey(k) - 1);
        const productionTimeSlotsByKey = buildProductionTimeline(orderedKeys, timelineSlots, shiftIdxByKey, perShift);

        const runs = splitMachineRuns(machineNo, byTime, timelineSlotsByKey);

        let totalDraw = 0;
        let totalFinish = 0;
        const jobDisplays: JobDisplay[] = [];

        for (const run of runs) {
          if (run.points.length === 0) continue;

          let runUnits = 0;
          let runWeightSum = 0;
          let runWeightHours = 0;
          let runWeightedWeight = 0;
          let runWeightedUnits = 0;
          let runSpeedSum = 0;
          let runSpeedHours = 0;

          for (const { entry, durationHours } of run.points) {
            const units = hourlyUnits(entry);
            const speed = parseNum(entry.speed_per_min);
            const weight = hourlyWeight(entry, gob);

            runUnits += units;

            if (weight !== null) {
              runWeightSum += weight * durationHours;
              runWeightHours += durationHours;
              if (units > 0) {
                runWeightedWeight += units * weight;
                runWeightedUnits += units;
              }
            }
            if (speed > 0) {
              runSpeedSum += speed * durationHours;
              runSpeedHours += durationHours;
            }
          }

          // Runtime minutes from production timeline (same as QualityReport) so split/Lehr Out boundaries are respected.
          let runtimeMinutes = 0;
          const first = run.points[0];
          const last = run.points[run.points.length - 1];
          if (first && last) {
            const firstSlot = productionTimeSlotsByKey[first.slot.time];
            const lastSlot = productionTimeSlotsByKey[last.slot.time];
            if (firstSlot && lastSlot) {
              runtimeMinutes = Math.round(Math.max(0, Math.min(1440, lastSlot.endMinutes - firstSlot.startMinutes)));
            } else {
              const firstMin = toReportTimelineMinutes(first.slot.time) ?? 0;
              const lastMin = toReportTimelineMinutes(last.slot.time) ?? firstMin;
              const startMin = firstMin - first.durationHours * 60;
              runtimeMinutes = Math.round(Math.max(0, Math.min(1440, lastMin - startMin)));
            }
          }

          const weight =
            runWeightedUnits > 0
              ? runWeightedWeight / runWeightedUnits
              : runWeightHours > 0
                ? runWeightSum / runWeightHours
                : 0;
          const speed = runSpeedHours > 0 ? runSpeedSum / runSpeedHours : 0;

          // Align with QualityReport.tsx "Machine Wise Production and Efficiency":
          // DRAW  = AS PER SPEED -> TOTAL DRAW  = (Weight * Speed * Gob * MIN) / 1,000,000
          // FINISH= ACTUAL TOTAL   -> DRAW      = (Weight * Actual Units) / 1,000,000
          // Use displayed-precision speed/weight like QualityReport for the As-Per-Speed target.
          const displaySpeed = Number.isFinite(speed) ? parseFloat(speed.toFixed(1)) : 0;
          const displayWeight = Number.isFinite(weight) ? parseFloat(weight.toFixed(1)) : 0;
          const asPerSpeedUnits = displaySpeed * gob * runtimeMinutes;
          const asPerSpeedDraw = (displayWeight * asPerSpeedUnits) / 1_000_000;
          const actualDraw = (weight * runUnits) / 1_000_000;

          totalDraw += asPerSpeedDraw;
          totalFinish += actualDraw;

          const bName = bottleNameFor(run.bottleId, bottles);
          if (bName) {
            jobDisplays.push({ bottleName: bName, avgSpeed: speed });
          }
        }

        const percent = totalDraw > 0 ? (totalFinish / totalDraw) * 100 : null;

        return {
          machineNo,
          jobs: jobDisplays,
          draw: totalDraw,
          finish: totalFinish,
          percent,
        };
      });

      const totalDraw = machineDataList.reduce((s, m) => s + m.draw, 0);
      const totalFinish = machineDataList.reduce((s, m) => s + m.finish, 0);
      const totalPercent = totalDraw > 0 ? (totalFinish / totalDraw) * 100 : null;

      return {
        date: d,
        dateKey: key,
        dateLabel: toDisplay(d),
        machines: machineDataList,
        totalDraw,
        totalFinish,
        totalPercent,
      };
    });
  }, [dateRange, dayData, machines, bottles]);

  const rows = allRows.slice(0, MAX_ROWS);
  const monthLabel = `${MONTH_NAMES[selectedMonth]} ${selectedYear}`;
  const reportHeader = useMemo(
    () => getReportHeaderLines(`${activeMonth}-01`),
    [activeMonth]
  );

  // A4 Landscape fit-to-width Excel (.xlsx) export matching the exact monthly
  // draw numbers and spreadsheet layout.
  const handleExportExcel = useCallback(async () => {
    if (loading) {
      toast.error('Monthly Draw data is still loading. Please try again in a moment.');
      return;
    }
    try {
      const exceljsModule: any = await import('exceljs');
      const ExcelJS = exceljsModule.Workbook ? exceljsModule : exceljsModule.default;

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet(`Monthly Draw ${activeMonth}`);
      worksheet.views = [{ showGridLines: false }];

      // 1 (Date) + 4*4 (Machines 1-4: Job Name, Draw, Finish, %) + 3 (Total: Draw, Finish, %) = 20 cols
      const colCount = 20;
      const colWidths = [
        11,
        24, 9.5, 9.5, 7.5,
        24, 9.5, 9.5, 7.5,
        24, 9.5, 9.5, 7.5,
        24, 9.5, 9.5, 7.5,
        10, 10, 8,
      ];
      colWidths.forEach((w, idx) => {
        worksheet.getColumn(idx + 1).width = w;
      });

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

      // Subtitle row (Month + Report title)
      worksheet.getRow(rowNum).getCell(1).value = `Month: ${monthLabel} — All Machine — Monthly Production Performance`;
      worksheet.mergeCells(rowNum, 1, rowNum, colCount);
      const r2 = worksheet.getRow(rowNum);
      r2.height = 20;
      r2.getCell(1).font = { bold: true, size: 10.5, color: { argb: 'FF1E293B' } };
      r2.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      rowNum++;

      // Group header row (Date | Machine No.1..4 | Total)
      const groupRow = worksheet.getRow(rowNum);
      groupRow.height = 18;
      groupRow.getCell(1).value = 'DATE';
      worksheet.mergeCells(rowNum, 1, rowNum + 1, 1);

      let cCursor = 2;
      for (const m of MACHINE_NOS) {
        groupRow.getCell(cCursor).value = `MACHINE NO.${m}`;
        worksheet.mergeCells(rowNum, cCursor, rowNum, cCursor + 3);
        cCursor += 4;
      }
      groupRow.getCell(cCursor).value = 'TOTAL';
      worksheet.mergeCells(rowNum, cCursor, rowNum, cCursor + 2);

      for (let c = 1; c <= colCount; c++) {
        const cell = groupRow.getCell(c);
        cell.font = { bold: true, size: 8.5, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        applyBorder(cell);
      }
      rowNum++;

      // Sub-column header row (Job Name, Draw, Finish, %)
      const subRow = worksheet.getRow(rowNum);
      subRow.height = 16;
      subRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      applyBorder(subRow.getCell(1));
      cCursor = 2;
      for (let mIdx = 0; mIdx < MACHINE_NOS.length; mIdx++) {
        const labels = ['JOB NAME', 'DRAW', 'FINISH', '%'];
        labels.forEach((lbl, offset) => {
          const cell = subRow.getCell(cCursor + offset);
          cell.value = lbl;
          cell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBHEADER_FILL } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          applyBorder(cell);
        });
        cCursor += 4;
      }
      ['DRAW', 'FINISH', '%'].forEach((lbl, offset) => {
        const cell = subRow.getCell(cCursor + offset);
        cell.value = lbl;
        cell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBHEADER_FILL } };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        applyBorder(cell);
      });
      rowNum++;

      // Data rows
      for (const row of rows) {
        const excelRow = worksheet.getRow(rowNum);
        const lineCount = Math.max(
          1,
          ...row.machines.map((m) =>
            m.jobs.reduce((acc, j) => acc + (j.avgSpeed > 0 ? 2 : 1), 0)
          )
        );
        excelRow.height = Math.max(18, lineCount * 13);

        const dateCell = excelRow.getCell(1);
        dateCell.value = row.dateLabel;
        dateCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        dateCell.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(dateCell);

        let colIdx = 2;
        for (const m of row.machines) {
          const jobText = m.jobs
            .map((j) =>
              j.avgSpeed > 0
                ? `${j.bottleName}\nAvg Speed: ${j.avgSpeed.toFixed(1)}`
                : j.bottleName
            )
            .join('\n');

          const jobCell = excelRow.getCell(colIdx++);
          jobCell.value = jobText;
          jobCell.font = { size: 7.5, color: { argb: 'FF1E293B' } };
          jobCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
          applyBorder(jobCell);

          const drawCell = excelRow.getCell(colIdx++);
          drawCell.value = m.draw > 0 ? Number(fmt3(m.draw)) : '';
          if (typeof drawCell.value === 'number') drawCell.numFmt = '0.000';
          drawCell.font = { size: 8, color: { argb: 'FF1E293B' } };
          drawCell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(drawCell);

          const finishCell = excelRow.getCell(colIdx++);
          finishCell.value = m.finish > 0 ? Number(fmt3(m.finish)) : '';
          if (typeof finishCell.value === 'number') finishCell.numFmt = '0.000';
          finishCell.font = { size: 8, color: { argb: 'FF1E293B' } };
          finishCell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(finishCell);

          const pctStr = fmtEff(m.percent);
          const pctCell = excelRow.getCell(colIdx++);
          pctCell.value = pctStr ? Number(pctStr) : '';
          if (typeof pctCell.value === 'number') pctCell.numFmt = '0.0';
          pctCell.font = { size: 8, color: { argb: 'FF1E293B' } };
          pctCell.alignment = { horizontal: 'center', vertical: 'middle' };
          applyBorder(pctCell);
        }

        const tDrawCell = excelRow.getCell(colIdx++);
        tDrawCell.value = row.totalDraw > 0 ? Number(fmt3(row.totalDraw)) : '';
        if (typeof tDrawCell.value === 'number') tDrawCell.numFmt = '0.000';
        tDrawCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        tDrawCell.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(tDrawCell);

        const tFinishCell = excelRow.getCell(colIdx++);
        tFinishCell.value = row.totalFinish > 0 ? Number(fmt3(row.totalFinish)) : '';
        if (typeof tFinishCell.value === 'number') tFinishCell.numFmt = '0.000';
        tFinishCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        tFinishCell.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(tFinishCell);

        const tPctStr = fmtEff(row.totalPercent);
        const tPctCell = excelRow.getCell(colIdx++);
        tPctCell.value = tPctStr ? Number(tPctStr) : '';
        if (typeof tPctCell.value === 'number') tPctCell.numFmt = '0.0';
        tPctCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        tPctCell.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(tPctCell);

        rowNum++;
      }

      // Total summary row
      const sumRow = worksheet.getRow(rowNum);
      sumRow.height = 18;
      const sumLabelCell = sumRow.getCell(1);
      sumLabelCell.value = 'TOTAL';
      sumLabelCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
      sumLabelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
      sumLabelCell.alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorder(sumLabelCell);

      let sCol = 2;
      for (const m of MACHINE_NOS) {
        const machineTotal = rows.reduce(
          (acc, r) => {
            const md = r.machines.find((x) => x.machineNo === m);
            return {
              draw: acc.draw + (md?.draw ?? 0),
              finish: acc.finish + (md?.finish ?? 0),
            };
          },
          { draw: 0, finish: 0 }
        );
        const percent = machineTotal.draw > 0 ? (machineTotal.finish / machineTotal.draw) * 100 : null;

        const blankJob = sumRow.getCell(sCol++);
        blankJob.value = '';
        blankJob.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        applyBorder(blankJob);

        const mDraw = sumRow.getCell(sCol++);
        mDraw.value = machineTotal.draw > 0 ? Number(fmt3(machineTotal.draw)) : '';
        if (typeof mDraw.value === 'number') mDraw.numFmt = '0.000';
        mDraw.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        mDraw.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        mDraw.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(mDraw);

        const mFinish = sumRow.getCell(sCol++);
        mFinish.value = machineTotal.finish > 0 ? Number(fmt3(machineTotal.finish)) : '';
        if (typeof mFinish.value === 'number') mFinish.numFmt = '0.000';
        mFinish.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        mFinish.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        mFinish.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(mFinish);

        const mPctStr = fmtEff(percent);
        const mPct = sumRow.getCell(sCol++);
        mPct.value = mPctStr ? Number(mPctStr) : '';
        if (typeof mPct.value === 'number') mPct.numFmt = '0.0';
        mPct.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
        mPct.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
        mPct.alignment = { horizontal: 'center', vertical: 'middle' };
        applyBorder(mPct);
      }

      const grandDraw = rows.reduce((s, r) => s + r.totalDraw, 0);
      const grandFinish = rows.reduce((s, r) => s + r.totalFinish, 0);
      const grandPercent = grandDraw > 0 ? (grandFinish / grandDraw) * 100 : null;

      const gDrawCell = sumRow.getCell(sCol++);
      gDrawCell.value = grandDraw > 0 ? Number(fmt3(grandDraw)) : '';
      if (typeof gDrawCell.value === 'number') gDrawCell.numFmt = '0.000';
      gDrawCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
      gDrawCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
      gDrawCell.alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorder(gDrawCell);

      const gFinishCell = sumRow.getCell(sCol++);
      gFinishCell.value = grandFinish > 0 ? Number(fmt3(grandFinish)) : '';
      if (typeof gFinishCell.value === 'number') gFinishCell.numFmt = '0.000';
      gFinishCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
      gFinishCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
      gFinishCell.alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorder(gFinishCell);

      const gPctStr = fmtEff(grandPercent);
      const gPctCell = sumRow.getCell(sCol++);
      gPctCell.value = gPctStr ? Number(gPctStr) : '';
      if (typeof gPctCell.value === 'number') gPctCell.numFmt = '0.0';
      gPctCell.font = { bold: true, size: 8, color: { argb: 'FF1E293B' } };
      gPctCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUMMARY_FILL } };
      gPctCell.alignment = { horizontal: 'center', vertical: 'middle' };
      applyBorder(gPctCell);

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
      a.download = `Monthly_Draw_Report_${activeMonth}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`Exported Monthly Draw Report — ${monthLabel} to Excel`);
    } catch (err) {
      console.error(err);
      toast.error('Failed to export Monthly Draw Excel. Please try again.');
    }
  }, [loading, rows, activeMonth, monthLabel, reportHeader]);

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

  const AMR_HEAD_ROW1_H = 31;
  const AMR_HEAD_ROW2_TOP = AMR_HEAD_ROW1_H - 1;
  const stickyThStyle = (top: number, last = false): React.CSSProperties => ({
    ...thStyle(last),
    position: 'sticky',
    top,
    zIndex: 20,
    backgroundColor: C.headerBg,
  });

  return (
    <div className="amr-print-root" style={{ marginTop: '4px' }}>
      <style>{`
        .amr-table tbody tr:hover td { background-color: #f8fafc; }
        .amr-table tbody tr.amr-total:hover td { background-color: #f0f4fa; }
        @media print {
          @page { size: A4 landscape; margin: 4mm 5mm; }
          html, body {
            width: 297mm;
            height: 210mm;
            margin: 0 !important;
            padding: 0 !important;
            overflow: hidden !important;
          }
          .amr-print-root {
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            page-break-before: avoid !important;
            break-before: avoid !important;
            page-break-after: avoid !important;
            break-after: avoid !important;
          }
          .amr-print-root .amr-card {
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            overflow: visible !important;
            page-break-inside: avoid !important;
            break-inside: avoid !important;
          }
          .amr-print-root .amr-table-wrap {
            overflow: visible !important;
            width: 100% !important;
            max-width: 100% !important;
          }
          .amr-print-root .amr-table {
            width: 100% !important;
            min-width: 0 !important;
            table-layout: auto !important;
            border-collapse: collapse !important;
            page-break-inside: avoid !important;
            break-inside: avoid !important;
          }
          .amr-print-root .amr-table th,
          .amr-print-root .amr-table td {
            padding: 0.5px 2px !important;
            font-size: 6px !important;
            line-height: 1.05 !important;
            white-space: nowrap !important;
          }
          .amr-print-root .amr-table td div {
            margin-top: 0 !important;
            line-height: 1.05 !important;
          }
          .amr-print-root .amr-table td div > div:nth-child(2) {
            font-size: 6px !important;
            margin-top: 0 !important;
          }
          .amr-print-root .amr-table thead {
            display: table-header-group;
          }
          .amr-print-root .amr-table thead.qm-sticky-head th {
            position: static !important;
          }
          .amr-print-root .amr-table tr {
            page-break-inside: avoid !important;
            break-inside: avoid !important;
            height: auto !important;
          }
          .amr-print-root .amr-screen-meta {
            display: none !important;
          }
        }
      `}</style>
      <div className="amr-card" style={{ backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: '10px', boxShadow: '0 1px 4px rgba(0,0,0,0.05)', overflow: 'clip' }}>
        <div className="amr-screen-meta" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '9px 12px', backgroundColor: C.headerBg, borderBottom: `1px solid ${C.border}` }}>
          <div style={{ fontSize: '12px', fontWeight: 600, color: C.textMuted, whiteSpace: 'nowrap' }}>
            Month: <span style={{ color: C.textMain }}>{monthLabel}</span>
          </div>
          <h2 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#1e293b', textAlign: 'center' }}>
            All Machine — Monthly Production Performance
          </h2>
          <div style={{ fontSize: '11px', color: C.textMuted, whiteSpace: 'nowrap' }}>
            {rows.length} day{rows.length === 1 ? '' : 's'}
          </div>
        </div>

        {loading && (
          <div style={{ padding: '6px 14px', fontSize: '12px', color: C.textMuted, borderBottom: `1px solid ${C.border}` }}>
            Loading production data for {monthLabel}…
          </div>
        )}
        {error && (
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
            Could not load data — {error}
          </div>
        )}

        <div className="amr-table-wrap" style={{ minWidth: 0, width: '100%', maxWidth: '100%', overflowX: 'auto', overflowY: 'hidden', boxSizing: 'border-box' }}>
          <table className="amr-table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: '1800px' }}>
            <thead className="qm-sticky-head">
              <tr style={{ backgroundColor: C.headerBg, height: AMR_HEAD_ROW1_H }}>
                <th rowSpan={2} style={{ ...stickyThStyle(0), width: '80px', borderBottom: `2px solid ${C.border}` }}>Date</th>
                {MACHINE_NOS.map((m) => (
                  <th key={m} colSpan={4} style={{ ...stickyThStyle(0), borderBottom: `1px solid ${C.border}` }}>
                    Machine No.{m}
                  </th>
                ))}
                <th colSpan={3} style={{ ...stickyThStyle(0, true), borderBottom: `1px solid ${C.border}` }}>Total</th>
              </tr>
              <tr style={{ backgroundColor: C.headerBg }}>
                {MACHINE_NOS.map((m) => (
                  <React.Fragment key={m}>
                    <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '140px', borderBottom: `2px solid ${C.border}` }}>Job Name</th>
                    <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '80px', borderBottom: `2px solid ${C.border}` }}>Draw</th>
                    <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '80px', borderBottom: `2px solid ${C.border}` }}>Finish</th>
                    <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '60px', borderBottom: `2px solid ${C.border}` }}>%</th>
                  </React.Fragment>
                ))}
                <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '80px', borderBottom: `2px solid ${C.border}` }}>Draw</th>
                <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP), width: '80px', borderBottom: `2px solid ${C.border}` }}>Finish</th>
                <th style={{ ...stickyThStyle(AMR_HEAD_ROW2_TOP, true), width: '60px', borderBottom: `2px solid ${C.border}` }}>%</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.dateKey}>
                  <td style={{ ...td, fontWeight: 600 }}>{row.dateLabel}</td>
                  {row.machines.map((m) => (
                    <React.Fragment key={m.machineNo}>
                      <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', minWidth: '140px', verticalAlign: 'top' }}>
                        {m.jobs.length > 0 ? (
                          m.jobs.map((j, idx) => (
                            <div key={idx} style={idx > 0 ? { marginTop: '8px' } : undefined}>
                              <div>{j.bottleName}</div>
                              {j.avgSpeed > 0 && (
                                <div style={{ fontSize: '10px', color: C.textMuted, marginTop: '2px' }}>
                                  Avg Speed: {j.avgSpeed.toFixed(1)}
                                </div>
                              )}
                            </div>
                          ))
                        ) : ''}
                      </td>
                      <td style={td}>{m.draw > 0 ? fmt3(m.draw) : ''}</td>
                      <td style={td}>{m.finish > 0 ? fmt3(m.finish) : ''}</td>
                      <td style={td}>{fmtEff(m.percent)}</td>
                    </React.Fragment>
                  ))}
                  <td style={{ ...td, fontWeight: 600 }}>{row.totalDraw > 0 ? fmt3(row.totalDraw) : ''}</td>
                  <td style={{ ...td, fontWeight: 600 }}>{row.totalFinish > 0 ? fmt3(row.totalFinish) : ''}</td>
                  <td style={{ ...tdLast, fontWeight: 600 }}>{fmtEff(row.totalPercent)}</td>
                </tr>
              ))}
              <tr className="amr-total" style={{ backgroundColor: '#f0f4fa', borderTop: `2px solid ${C.border}` }}>
                <td style={{ ...td, fontWeight: 700 }}>Total</td>
                {MACHINE_NOS.map((m) => {
                  const machineTotal = rows.reduce(
                    (acc, row) => {
                      const md = row.machines.find((x) => x.machineNo === m);
                      return {
                        draw: acc.draw + (md?.draw ?? 0),
                        finish: acc.finish + (md?.finish ?? 0),
                      };
                    },
                    { draw: 0, finish: 0 }
                  );
                  const percent = machineTotal.draw > 0 ? (machineTotal.finish / machineTotal.draw) * 100 : null;
                  return (
                    <React.Fragment key={m}>
                      <td style={td} />
                      <td style={{ ...td, fontWeight: 700 }}>{machineTotal.draw > 0 ? fmt3(machineTotal.draw) : ''}</td>
                      <td style={{ ...td, fontWeight: 700 }}>{machineTotal.finish > 0 ? fmt3(machineTotal.finish) : ''}</td>
                      <td style={{ ...td, fontWeight: 700 }}>{fmtEff(percent)}</td>
                    </React.Fragment>
                  );
                })}
                {(() => {
                  const grandDraw = rows.reduce((s, r) => s + r.totalDraw, 0);
                  const grandFinish = rows.reduce((s, r) => s + r.totalFinish, 0);
                  const grandPercent = grandDraw > 0 ? (grandFinish / grandDraw) * 100 : null;
                  return (
                    <>
                      <td style={{ ...td, fontWeight: 700 }}>{grandDraw > 0 ? fmt3(grandDraw) : ''}</td>
                      <td style={{ ...td, fontWeight: 700 }}>{grandFinish > 0 ? fmt3(grandFinish) : ''}</td>
                      <td style={{ ...tdLast, fontWeight: 700 }}>{fmtEff(grandPercent)}</td>
                    </>
                  );
                })()}
              </tr>
            </tbody>
          </table>
        </div>

        {!loading && !error && rows.length === 0 && (
          <div style={{ padding: '8px 14px', fontSize: '12px', color: C.textMuted, borderTop: `1px solid ${C.border}` }}>
            No production data found for {monthLabel}.
          </div>
        )}
      </div>
    </div>
  );
});

AllMachineReport.displayName = 'AllMachineReport';

export default AllMachineReport;