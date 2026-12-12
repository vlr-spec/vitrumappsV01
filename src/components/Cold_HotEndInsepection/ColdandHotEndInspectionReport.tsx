import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { qualityRepository } from '../../services/qualityRepository';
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
  type SectionRow,
} from './MachineView';

type TopTab = 'machine-view' | 'hot-end' | 'cold-end';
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

const TOP_TABS: { id: TopTab; label: string }[] = [
  { id: 'machine-view', label: 'Machine View' },
  { id: 'hot-end', label: 'Hot End Inspection' },
  { id: 'cold-end', label: 'Cold End Inspection' },
];

const MACHINES: MachineId[] = [1, 2, 3, 4];
const SHIFT_LABELS = ['Shift 1', 'Shift 2', 'Shift 3'] as const;
const SHIFT_HOUR_LABELS: string[][] = [
  ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00'],
  ['15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00'],
  ['23:00', '00:00', '01:00', '02:00', '03:00', '04:00', '05:00', '06:00'],
];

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
const SHIFT_CELL_BG = ['#eaf2ff', '#e8faf0', '#fffce8'];
const SHIFT_CELL_COLOR = ['#3b72cc', '#2d8a58', '#b07c1a'];
const SHIFT_BORDERS = ['#c7daff', '#b6efd1', '#f0dfa0'];

const getLayout = (machine: MachineId): { sections: number[]; subCols: string[]; layoutName: string } => {
  if (machine === 1 || machine === 4) {
    return { sections: [...SECTIONS_A], subCols: [...SUBCOLS_A], layoutName: 'Layout A' };
  }
  return { sections: [...SECTIONS_B], subCols: [...SUBCOLS_B], layoutName: 'Layout B' };
};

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
  date: '',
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
const buildShiftRows = (shiftIndex: number, existingRows: ShiftRow[] | undefined, jobsByTime: Record<string, HourJobInfo>): ShiftRow[] => {
  const times = SHIFT_HOUR_LABELS[shiftIndex] ?? [];
  const existingByKey = new Map<string, ShiftRow>();
  for (const r of existingRows ?? []) existingByKey.set(r.key, r);

  const rows: ShiftRow[] = [];
  // initial mould row (always first)
  const initialKey = `mould-initial-${shiftIndex}`;
  const existingInitial = existingByKey.get(initialKey);
  rows.push(existingInitial && existingInitial.kind === 'mould' ? { ...existingInitial } : makeMouldRow(initialKey));

  let prevJobId = '';
  let hasPrev = false;
  for (const t of times) {
    const info = jobsByTime[t];
    const jobId = info?.jobId ?? '';
    const jobName = info?.jobName ?? '';

    // Mid-shift job change: insert mould row above this hour (when job actually changes to a different non-empty/empty as per jobId change)
    if (hasPrev && jobId !== prevJobId) {
      const mouldKey = `mould-${shiftIndex}-${t}-${jobId || 'none'}`;
      const existingMould = existingByKey.get(mouldKey);
      const mouldRow: MouldRowData = existingMould && existingMould.kind === 'mould'
        ? { ...existingMould, jobId, jobName }
        : makeMouldRow(mouldKey, jobId, jobName);
      rows.push(mouldRow);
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
}

const InspectionTable: React.FC<InspectionTableProps> = ({
  data,
  sections,
  subCols,
  defectGroups,
  defectsLoading,
  onMouldCheckChange,
  onMouldFieldChange,
  onHourChange,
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
    padding: '7px 6px',
    color: C.headerText,
    fontWeight: 800,
    fontSize: '12px',
    letterSpacing: '0.02em',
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
    height: '32px',
  };

  const headRow1Ref = useRef<HTMLTableRowElement>(null);
  const headRow2Ref = useRef<HTMLTableRowElement>(null);
  const [head1H, setHead1H] = useState(34);
  const [head2H, setHead2H] = useState(34);

  useLayoutEffect(() => {
    const measure = () => {
      if (headRow1Ref.current) setHead1H(headRow1Ref.current.getBoundingClientRect().height);
      if (headRow2Ref.current) setHead2H(headRow2Ref.current.getBoundingClientRect().height);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [sections.length, subCols.length]);

  const top2 = head1H;
  const top3 = head1H + head2H;

  // helper: is this sub-column the last in its section group? (outer boundary)
  const isSectionEnd = (subIdx: number) => subIdx === subCols.length - 1;

  const sectionEndBorder = `2px solid ${C.borderStrong}`;
  const shiftEndBorder = `2px solid ${C.borderStrong}`;

  return (
    <div style={{ backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: '0 1px 2px rgba(0,0,0,0.04)', overflow: 'hidden' }}>
      <div ref={scrollRef} style={{ overflowX: 'auto' }} onScroll={() => setHoveredCellId(null)}>
        <table style={{ width: '100%', minWidth: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '12px', tableLayout: 'auto' }}>
        <thead>
          <tr ref={headRow1Ref}>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, left: 0, zIndex: 30, minWidth: 76, width: 76, textAlign: 'left', paddingLeft: 10, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Shift</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, left: 76, zIndex: 30, minWidth: 86, width: 86, textAlign: 'left', paddingLeft: 10, boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder }}>Sections</th>
            <th colSpan={sectionColSpan} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, fontSize: '12px', boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder }}>Section Checks</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 72, width: 72, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Eff%</th>
            <th colSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 140, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Weight</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 180, borderRight: 'none', boxShadow: `inset 0 -1px 0 ${C.border}` }}>Remark</th>
          </tr>
          <tr ref={headRow2Ref}>
            {sections.map((section) => (
              <th
                key={`sec-${section}`}
                colSpan={subCols.length}
                style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: subCols.length * 60, fontSize: '13px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder }}
              >
                {section}
              </th>
            ))}
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 70, width: 70, fontSize: '12px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}>F</th>
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 70, width: 70, fontSize: '12px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}>R</th>
          </tr>
          <tr>
            <th style={{ ...thBase, position: 'sticky', top: top3, left: 0, zIndex: 30, fontSize: '10px', color: C.textMuted, padding: '3px 4px', boxShadow: `inset 0 -1px 0 ${C.border}` }}>&nbsp;</th>
            <th style={{ ...thBase, position: 'sticky', top: top3, left: 76, zIndex: 30, fontSize: '10px', color: C.textMuted, padding: '3px 4px', boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: sectionEndBorder }}>&nbsp;</th>
            {sections.flatMap((section) =>
              subCols.map((sub, subIdx) => (
                <th key={`sub-${section}-${sub}`} style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, minWidth: 60, padding: '4px 4px', fontSize: '12px', color: '#334155', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}`, borderRight: isSectionEnd(subIdx) ? sectionEndBorder : `1px solid ${C.border}` }}>
                  {sub}
                </th>
              )),
            )}
            <th style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, padding: '3px 2px', fontSize: '10px', color: C.textMuted, boxShadow: `inset 0 -1px 0 ${C.border}` }}>%</th>
            <th style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, padding: '3px 2px', fontSize: '10px', color: C.textMuted, boxShadow: `inset 0 -1px 0 ${C.border}` }}>F</th>
            <th style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, padding: '3px 2px', fontSize: '10px', color: C.textMuted, boxShadow: `inset 0 -1px 0 ${C.border}` }}>R</th>
            <th style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, padding: '3px 2px', fontSize: '10px', color: C.textMuted, borderRight: 'none', boxShadow: `inset 0 -1px 0 ${C.border}` }}>&nbsp;</th>
          </tr>
        </thead>
        <tbody>

          {data.shifts.map((shift, shiftIndex) => {
            const shiftLabel = SHIFT_LABELS[shiftIndex];
            const rows = shift.rows;
            const rowsInShift = rows.length;
            const rowBg = SHIFT_ROW_BG[shiftIndex] ?? '#ffffff';
            const shiftBg = SHIFT_CELL_BG[shiftIndex] ?? '#f8fafc';
            const shiftColor = SHIFT_CELL_COLOR[shiftIndex] ?? C.textMain;
            const shiftBorder = SHIFT_BORDERS[shiftIndex] ?? C.border;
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
                      {rowIndex === 0 && (
                        <td
                          rowSpan={rowsInShift}
                          style={{
                            ...tdBase,
                            position: 'sticky',
                            left: 0,
                            zIndex: 10,
                            backgroundColor: shiftBg,
                            color: shiftColor,
                            fontWeight: 800,
                            fontSize: '13px',
                            padding: '8px 10px',
                            borderRight: `1px solid ${shiftBorder}`,
                            borderBottom: shiftEndBorder,
                            verticalAlign: 'top',
                          }}
                        >
                          {shiftLabel}
                        </td>
                      )}
                      <td
                        style={{
                          ...tdBase,
                          position: 'sticky',
                          left: 76,
                          zIndex: 10,
                          backgroundColor: stickyBg,
                          fontWeight: isMould ? 800 : 700,
                          fontSize: isMould ? '13px' : '12px',
                          padding: '4px 10px',
                          color: isMould ? C.textMain : '#334155',
                          whiteSpace: 'nowrap',
                          fontVariantNumeric: isMould ? undefined : 'tabular-nums',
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
                            return (
                              <td key={`${rowKey}-${k}`} style={{ ...tdBase, backgroundColor: bg, borderRight, borderBottom: rowBottom }}>
                                <input
                                  type="number"
                                  inputMode="decimal"
                                  style={numericStyle}
                                  value={mouldRow?.checks[k] ?? ''}
                                  onChange={(e) => onMouldCheckChange(shiftIndex, rowKey, k, e.target.value)}
                                  onFocus={(e) => focusInput(e.currentTarget)}
                                  onBlur={(e) => { e.currentTarget.style.borderColor='transparent'; e.currentTarget.style.boxShadow='none'; e.currentTarget.style.backgroundColor='transparent'; e.currentTarget.style.color=''; }}
                                  aria-label={`${shiftLabel} ${label} section ${section} ${sub}`}
                                />
                              </td>
                            );
                          }
                          const cellId = `${shiftIndex}-${rowKey}-${section}-${sub}`;
                          return (
                            <td key={`${rowKey}-${k}`} style={{ ...tdBase, backgroundColor: 'inherit', borderRight, borderBottom: rowBottom }}>
                              <DefectDropdown
                                value={hourRow?.values.checks[k] ?? ''}
                                onChange={(v) => onHourChange(shiftIndex, rowKey, 'checks', v, k)}
                                defectGroups={defectGroups}
                                isLoading={defectsLoading}
                                align="center"
                                cellId={cellId}
                                hoveredCellId={hoveredCellId}
                                onCellHover={setHoveredCellId}
                              />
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
};

export const ColdandHotEndInspectionReport: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TopTab>('hot-end');
  const [activeMachine, setActiveMachine] = useState<MachineId>(1);
  const [formData, setFormData] = useState<Record<MachineId, MachineFormData>>(() => makeInitialData());
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle', message: '' });
  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);
  const [defectsLoading, setDefectsLoading] = useState(false);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [appHeaderH, setAppHeaderH] = useState(64);

  useEffect(() => {
    let mounted = true;
    setDefectsLoading(true);
    qualityRepository
      .getDefects(true)
      .then((defects) => { if (!mounted) return; setDefectGroups(groupDefectsByType(defects)); })
      .catch(() => { if (!mounted) return; setDefectGroups([]); })
      .finally(() => { if (mounted) setDefectsLoading(false); });
    return () => { mounted = false; };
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

  const currentMachineData = formData[activeMachine];
  const layout = useMemo(() => getLayout(activeMachine), [activeMachine]);

  const machineConfigs = useMemo<MachineConfig[]>(() => {
    return DEFAULT_MACHINE_CONFIGS.map((machineConfig) => {
      const machineId = machineConfig.id as MachineId;
      const machineData = formData[machineId];
      const { sections, subCols } = getLayout(machineId);
      const defectsByKey = new Map<string, string[]>();

      for (const shift of machineData?.shifts ?? []) {
        for (const row of shift.rows) {
          if (row.kind !== 'hour') continue;
          for (const section of sections) {
            for (const sub of subCols) {
              const k = cellKey(section, sub);
              const raw = row.values.checks[k]?.trim();
              if (!raw) continue;
              const list = defectsByKey.get(k);
              if (list) list.push(raw);
              else defectsByKey.set(k, [raw]);
            }
          }
        }
      }

      if (defectsByKey.size === 0) return machineConfig;

      const rows: SectionRow[] = machineConfig.rows.map((row) => {
        let rowHasDefect = false;
        const cells: GobCell[] = row.cells.map((cell) => {
          const logged = defectsByKey.get(cellKey(row.section, cell.gob));
          if (!logged || logged.length === 0) return cell;

          rowHasDefect = true;
          const latestDefect = logged[logged.length - 1];
          const uniqueDefects = Array.from(new Set(logged));
          const meta = resolveDefectMeta(latestDefect, defectGroups);
          const style = meta ?? CUSTOM_DEFECT_STYLE;

          return {
            ...cell,
            status: 'defect',
            defectCount: logged.length,
            defectName: uniqueDefects.join(', '),
            defectBg: style.bg,
            defectColor: style.color,
            defectBorder: style.border,
            defectCategory: meta?.group,
          };
        });

        return rowHasDefect ? { ...row, status: 'defect', cells } : row;
      });

      const hasAnyDefect = rows.some((r) => r.status === 'defect');
      return {
        ...machineConfig,
        status: hasAnyDefect ? 'defect' : 'idle',
        rows,
      };
    });
  }, [formData, defectGroups]);

  // Resolve job names from ERP context (jobId -> job name). Fallback to jobId.
  const erp = useERP();
  const erpJobs = erp.jobs ?? [];
  const erpHistory = erp.productionHistory ?? [];
  const jobNameById = useMemo(() => {
    const map = new Map<string, string>();
    const all = [...(erpHistory || []), ...(erpJobs || [])];
    for (const j of all) {
      const jid = normalizeJobId((j as any).jobId ?? (j as any).id ?? (j as any).jobNumber);
      const jnum = normalizeJobId((j as any).jobNumber);
      const name = String((j as any).jobName ?? (j as any).name ?? '').trim();
      if (jid && name) map.set(jid, name);
      if (jnum && name && !map.has(jnum)) map.set(jnum, name);
    }
    return map;
  }, [erpJobs, erpHistory]);

  const resolveJobName = useCallback((jobId: string): string => {
    const id = normalizeJobId(jobId);
    if (!id) return '';
    return jobNameById.get(id) ?? id;
  }, [jobNameById]);

  // Fetch hourly production report for selected machine+date and auto-insert mid-shift mould rows on job change.
  useEffect(() => {
    const date = currentMachineData.date;
    if (!date) return;
    let cancelled = false;
    setJobsLoading(true);
    (async () => {
      try {
        const res = await qualityRepository.load(date);
        if (cancelled) return;
        if (!res.ok) {
          setSaveStatus({ kind: 'error', message: res.error || 'Could not load Hourly Production Report jobs for this date.' });
          return;
        }
        const machineKey = String(activeMachine);
        const machineHourly = (res.hourly?.[machineKey] ?? {}) as Record<string, any>;

        const jobsByTimeByShift: Record<string, HourJobInfo>[] = [0, 1, 2].map((si) => {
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

        setFormData((prev) => {
          const machine = prev[activeMachine];
          const nextShifts: ShiftValues[] = machine.shifts.map((shift, si) => {
            const jobsByTime = jobsByTimeByShift[si] ?? {};
            const nextRows = buildShiftRows(si, shift.rows, jobsByTime);
            return { rows: nextRows };
          });
          return { ...prev, [activeMachine]: { ...machine, shifts: nextShifts } };
        });
      } catch (err) {
        if (cancelled) return;
        setSaveStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Could not load Hourly Production Report jobs.' });
      } finally {
        if (!cancelled) setJobsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeMachine, currentMachineData.date, resolveJobName]);

  const setDateField = (value: string) => {
    setFormData((prev) => ({
      ...prev,
      [activeMachine]: { ...prev[activeMachine], date: value },
    }));
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleMouldCheckChange = (shiftIndex: number, rowKey: string, key: string, value: string) => {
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
  };

  const handleMouldFieldChange = (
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
  };

  const handleHourChange = (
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
  };

  const handleSave = () => {
    setSaveStatus({ kind: 'draft', message: `Saved for Machine ${activeMachine} (local session).` });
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

  const handleExport = async () => {
    try {
      setSaveStatus({ kind: 'idle', message: 'Preparing export...' });
      const exceljsModule = await import('exceljs');
      const ExcelJS = (exceljsModule as any).Workbook ? (exceljsModule as any) : (exceljsModule as any).default;
      const workbook = new ExcelJS.Workbook();
      const ws = workbook.addWorksheet('Hot End Inspection', {
        views: [{ state: 'frozen', ySplit: 6, xSplit: 2 }],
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

      const hr1 = 4, hr2 = 5, hr3 = 6;
      [hr1, hr2, hr3].forEach((r) => { ws.getRow(r).height = 18; });

      ws.mergeCells(hr1, 1, hr2, 1); ws.getCell(hr1, 1).value = 'Shift';
      ws.mergeCells(hr1, 2, hr2, 2); ws.getCell(hr1, 2).value = 'Sections';
      const checksStart = 3;
      const checksEnd = 2 + sections.length * subCols.length;
      ws.mergeCells(hr1, checksStart, hr1, checksEnd); ws.getCell(hr1, checksStart).value = 'Section Checks';
      const effCol = checksEnd + 1;
      ws.mergeCells(hr1, effCol, hr2, effCol); ws.getCell(hr1, effCol).value = 'Eff%';
      const wFCol = effCol + 1; const wRCol = effCol + 2;
      ws.mergeCells(hr1, wFCol, hr1, wRCol); ws.getCell(hr1, wFCol).value = 'Weight';
      const remarkCol = wRCol + 1;
      ws.mergeCells(hr1, remarkCol, hr2, remarkCol); ws.getCell(hr1, remarkCol).value = 'Remark';

      let col = checksStart;
      for (const sec of sections) {
        const start = col; const end = col + subCols.length - 1;
        ws.mergeCells(hr2, start, hr2, end); ws.getCell(hr2, start).value = sec;
        col = end + 1;
      }
      ws.getCell(hr2, wFCol).value = 'F'; ws.getCell(hr2, wRCol).value = 'R';

      ws.getCell(hr3, 1).value = ''; ws.getCell(hr3, 2).value = '';
      col = checksStart;
      for (const _sec of sections) { for (let si = 0; si < subCols.length; si++) { ws.getCell(hr3, col).value = subCols[si]; col++; } }
      ws.getCell(hr3, effCol).value = '%'; ws.getCell(hr3, wFCol).value = 'F'; ws.getCell(hr3, wRCol).value = 'R'; ws.getCell(hr3, remarkCol).value = '';

      for (let r = hr1; r <= hr3; r++) {
        for (let c = 1; c <= totalCols; c++) {
          const cell = ws.getCell(r, c);
          cell.fill = headerFill;
          cell.font = { bold: true, size: 10, color: { argb: 'FF1E293B' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          setBorder(cell, { top: borderThin, left: borderThin, bottom: borderThin, right: borderThin });
        }
      }
      for (let r = hr1; r <= hr3; r++) setBorder(ws.getCell(r, 2), { right: borderMed });
      col = checksStart;
      for (const _sec of sections) { const end = col + subCols.length - 1; for (let r = hr1; r <= hr3; r++) setBorder(ws.getCell(r, end), { right: borderMed }); col = end + 1; }
      for (let r = hr1; r <= hr3; r++) setBorder(ws.getCell(r, checksEnd), { right: borderMed });

      ws.getColumn(1).width = 10; ws.getColumn(2).width = 10;
      for (let c = checksStart; c <= checksEnd; c++) ws.getColumn(c).width = 6.5;
      ws.getColumn(effCol).width = 8; ws.getColumn(wFCol).width = 8; ws.getColumn(wRCol).width = 8; ws.getColumn(remarkCol).width = 24;

      let excelRow = hr3 + 1;
      currentMachineData.shifts.forEach((shift, shiftIndex) => {
        const shiftLabel = SHIFT_LABELS[shiftIndex];
        const rows = shift.rows;
        const startRowForShift = excelRow;

        rows.forEach((row, rowIndex) => {
          const rr = ws.getRow(excelRow); rr.height = 18;
          const isMould = row.kind === 'mould';
          const label = isMould ? 'Mould' : (row.kind === 'hour' ? row.time : '');
          ws.getCell(excelRow, 1).value = shiftLabel;
          ws.getCell(excelRow, 2).value = label;
          let c = checksStart;
          for (const sec of sections) {
            for (let si = 0; si < subCols.length; si++) {
              const k = cellKey(sec, subCols[si]);
              const v = isMould ? (row.checks[k] ?? '') : ((row as HourRowData).values.checks[k] ?? '');
              ws.getCell(excelRow, c).value = v || '';
              c++;
            }
          }
          ws.getCell(excelRow, effCol).value = (isMould ? row.eff : (row as HourRowData).values.eff) || '';
          ws.getCell(excelRow, wFCol).value = (isMould ? row.weightF : (row as HourRowData).values.weightF) || '';
          ws.getCell(excelRow, wRCol).value = (isMould ? row.weightR : (row as HourRowData).values.weightR) || '';
          ws.getCell(excelRow, remarkCol).value = (isMould ? row.remark : (row as HourRowData).values.remark) || '';

          const isLastInShift = rowIndex === rows.length - 1;
          for (let cc = 1; cc <= totalCols; cc++) {
            const cell = ws.getCell(excelRow, cc);
            cell.font = { size: 10, bold: isMould || cc <= 2, color: { argb: 'FF1E293B' } };
            cell.alignment = { horizontal: cc === 2 || cc === remarkCol ? 'left' : 'center', vertical: 'middle' };
            let isGroupEnd = cc === 2 || cc === checksEnd;
            if (!isGroupEnd && cc >= checksStart && cc <= checksEnd) {
              const offset = cc - checksStart;
              isGroupEnd = ((offset + 1) % subCols.length) === 0;
            }
            setBorder(cell, { top: borderThin, left: borderThin, bottom: isLastInShift ? borderMed : borderThin, right: isGroupEnd ? borderMed : borderThin });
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

  return (
    <div
      className={
        isMachineView
          ? 'w-full p-2 md:p-3 animate-in fade-in duration-200'
          : 'p-4 md:p-6 max-w-[1800px] mx-auto animate-in fade-in duration-200'
      }
      style={isMachineView ? undefined : { height: `calc(100vh - ${appHeaderH}px)` }}
    >
      <div
        className={
          isMachineView
            ? 'flex flex-col bg-white border border-slate-200 rounded-xl shadow-sm'
            : 'h-full min-h-0 flex flex-col bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden'
        }
      >
        <div className="shrink-0 bg-white">
          <div className="px-4 md:px-5 pt-3 border-b border-slate-200 bg-white">
            <div className="flex items-center gap-1 overflow-x-auto">
              {TOP_TABS.map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button key={tab.id} type="button" onClick={() => setActiveTab(tab.id)} className={`relative px-4 py-2.5 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors ${active ? 'border-blue-700 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'}`}>
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {!isMachineView && (
            <div className="p-4 md:p-5 space-y-4 border-b border-slate-200 bg-white">
              {activeTab === 'hot-end' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-2 flex-wrap">
                    {MACHINES.map((m) => {
                      const active = activeMachine === m;
                      return (
                        <button key={m} type="button" onClick={() => setActiveMachine(m)} className={`px-4 py-2 rounded-lg text-sm font-semibold border transition-colors ${active ? 'bg-blue-700 text-white border-blue-700 shadow-sm' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'}`} aria-pressed={active}>
                          Machine {m}
                        </button>
                      );
                    })}
                  </div>

                  <div className="bg-slate-50/60 border border-slate-200 rounded-lg p-3 md:p-4">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl flex-1">
                        <label className="block">
                          <span className="block text-xs font-bold text-slate-700 mb-1">Date</span>
                          <input type="date" value={currentMachineData.date} onChange={(e) => setDateField(e.target.value)} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" />
                        </label>
                        <div className="block">
                          <span className="block text-xs font-bold text-slate-700 mb-1">Job Name(s) <span className="font-normal text-slate-400">(from Hourly Production Report)</span></span>
                          <div className="min-h-[38px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-800">
                            {activeJobNames.length > 0 ? activeJobNames.join(', ') : <span className="text-slate-400 font-normal">{jobsLoading ? 'Loading...' : '—'}</span>}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-col items-start lg:items-end gap-1.5">
                        <div className="flex items-center gap-2">
                          <button type="button" onClick={handleSave} className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition-colors">Save</button>
                          <button type="button" onClick={handleExport} className="inline-flex items-center justify-center rounded-lg border border-blue-700 bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 transition-colors shadow-sm">Export</button>
                        </div>
                        {saveStatus.kind !== 'idle' && (
                          <p className={`text-xs font-semibold ${saveStatus.kind === 'exported' ? 'text-emerald-700' : saveStatus.kind === 'error' ? 'text-red-600' : 'text-slate-600'}`} role="status" aria-live="polite">{saveStatus.message}</p>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'cold-end' && (<div className="pt-1"><p className="text-sm font-semibold text-slate-700">Cold End Inspection</p><p className="text-xs text-slate-500 mt-0.5">Select a tab to configure this view.</p></div>)}
            </div>
          )}
        </div>

        <div
          className={
            isMachineView
              ? 'bg-slate-50/30 p-2 md:p-3'
              : 'flex-1 min-h-0 overflow-auto p-4 md:p-5 bg-slate-50/30'
          }
        >
          {activeTab === 'machine-view' && (
            <MachineView
              machines={machineConfigs}
              onSelectMachine={(machine) => {
                const id = machine.id;
                if (id === 1 || id === 2 || id === 3 || id === 4) {
                  setActiveMachine(id);
                  setActiveTab('hot-end');
                }
              }}
              onSelectGob={(selection) => {
                const id = selection.machine.id;
                if (id === 1 || id === 2 || id === 3 || id === 4) {
                  setActiveMachine(id);
                  setActiveTab('hot-end');
                }
              }}
            />
          )}
          {activeTab === 'cold-end' && (<EmptyState title="Cold End Inspection" description="This view is reserved for cold end inspection records. Configure inspection checkpoints, defect logging, and review workflows here when the cold end module is defined." />)}
          {activeTab === 'hot-end' && (
            <InspectionTable
              data={currentMachineData}
              sections={layout.sections}
              subCols={layout.subCols}
              defectGroups={defectGroups}
              defectsLoading={defectsLoading}
              onMouldCheckChange={handleMouldCheckChange}
              onMouldFieldChange={handleMouldFieldChange}
              onHourChange={handleHourChange}
            />
          )}
        </div>
      </div>
    </div>
  );
};

export default ColdandHotEndInspectionReport;
