import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { qualityRepository } from '../../services/qualityRepository';
import {
  groupDefectsByType,
  styleForDefectCategory,
  type DefectGroup,
} from '../../utils/defectCategories';

type TopTab = 'machine-view' | 'hot-end' | 'cold-end';
type MachineId = 1 | 2 | 3 | 4;
type SaveStatus = { kind: 'idle' | 'draft' | 'submitted'; message: string };

interface RowValues {
  checks: Record<string, string>;
  eff: string;
  weightF: string;
  weightR: string;
  remark: string;
}

interface ShiftValues {
  mould: Record<string, string>;
  mouldEff: string;
  mouldWeightF: string;
  mouldWeightR: string;
  mouldRemark: string;
  hours: RowValues[];
}

interface MachineFormData {
  jobName: string;
  date: string;
  shifts: ShiftValues[];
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

const SECTIONS_A = [1, 2, 4, 5, 6, 7, 8] as const;
const SECTIONS_B = [1, 2, 4, 5, 6, 7, 8, 9, 10] as const;
const SUBCOLS_A = ['F', 'M', 'R'] as const;
const SUBCOLS_B = ['F', 'R'] as const;

/* Hourly Production Report theme tokens */
const C = {
  border: '#e2e8f0',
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

const getLayout = (machine: MachineId): { sections: number[]; subCols: string[] } => {
  if (machine === 1 || machine === 4) {
    return { sections: [...SECTIONS_A], subCols: [...SUBCOLS_A] };
  }
  return { sections: [...SECTIONS_B], subCols: [...SUBCOLS_B] };
};

const makeEmptyRow = (): RowValues => ({
  checks: {},
  eff: '',
  weightF: '',
  weightR: '',
  remark: '',
});

const makeEmptyShift = (): ShiftValues => ({
  mould: {},
  mouldEff: '',
  mouldWeightF: '',
  mouldWeightR: '',
  mouldRemark: '',
  hours: SHIFT_HOUR_LABELS[0].map(() => makeEmptyRow()),
});

const makeEmptyMachineData = (): MachineFormData => ({
  jobName: '',
  date: '',
  shifts: SHIFT_LABELS.map(() => makeEmptyShift()),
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
const blurInput = (el: HTMLInputElement | null) => {
  if (!el) return;
  el.style.borderColor = 'transparent';
  el.style.backgroundColor = 'transparent';
  el.style.boxShadow = 'none';
  el.style.color = '';
};

type DefectStyle = { bg: string; color: string; border: string };

const resolveDefectStyle = (value: string, defectGroups: DefectGroup[]): DefectStyle | null => {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  for (const g of defectGroups) {
    if (g.items.some((it) => it.trim().toLowerCase() === v)) {
      const s = styleForDefectCategory(g.group);
      return { bg: s.bg, color: s.color, border: s.border };
    }
  }
  return null;
};

/** Searchable defect dropdown that opens on click/focus (no arrow icon). */
const DefectDropdown: React.FC<{
  value: string;
  onChange: (v: string) => void;
  defectGroups: DefectGroup[];
  isLoading: boolean;
  align?: 'left' | 'center';
  placeholder?: string;
}> = ({ value, onChange, defectGroups, isLoading, align = 'center', placeholder = '' }) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [hovered, setHovered] = useState(false);
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxH: number; openUp: boolean }>({
    top: 0, left: 0, width: 260, maxH: 280, openUp: false,
  });

  const selectedStyle = useMemo(() => resolveDefectStyle(value, defectGroups), [value, defectGroups]);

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
    if (!hovered || open || !value.trim() || !anchorRef.current) {
      setTooltipPos(null);
      return;
    }
    const r = anchorRef.current.getBoundingClientRect();
    const width = Math.min(360, Math.max(160, r.width + 80));
    let left = align === 'left' ? r.left : r.left + r.width / 2 - width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    setTooltipPos({ top: r.top - 8, left, width });
  }, [hovered, open, value, align]);

  return (
    <div
      ref={anchorRef}
      style={{ position: 'relative', width: '100%', height: '100%' }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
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
      {hovered && !open && value.trim() !== '' && tooltipPos && createPortal(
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

interface InspectionTableProps {
  data: MachineFormData;
  sections: number[];
  subCols: string[];
  defectGroups: DefectGroup[];
  defectsLoading: boolean;
  maxBodyHeight?: string;
  onMouldCheckChange: (shiftIndex: number, key: string, value: string) => void;
  onMouldFieldChange: (
    shiftIndex: number,
    field: 'mouldEff' | 'mouldWeightF' | 'mouldWeightR' | 'mouldRemark',
    value: string,
  ) => void;
  onHourChange: (
    shiftIndex: number,
    hourIndex: number,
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
  const stickyHead: React.CSSProperties = { ...thBase, position: 'sticky', top: 0, zIndex: 20, boxShadow: `inset 0 -1px 0 ${C.border}` };
  const stickyHead2: React.CSSProperties = { ...thBase, position: 'sticky', top: 34, zIndex: 20, boxShadow: `inset 0 -1px 0 ${C.border}` };
  const stickyHead3: React.CSSProperties = { ...thBase, position: 'sticky', top: 68, zIndex: 20, boxShadow: `inset 0 -1px 0 ${C.border}` };
  const stickyCorner: React.CSSProperties = { ...thBase, position: 'sticky', top: 0, zIndex: 30, backgroundColor: C.headerBg, boxShadow: `inset 0 -1px 0 ${C.border}` };
  const stickyCorner3: React.CSSProperties = { ...thBase, position: 'sticky', top: 68, zIndex: 30, backgroundColor: C.headerBg, boxShadow: `inset 0 -1px 0 ${C.border}` };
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

  return (
    <div style={{ backgroundColor: C.white, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: '0 1px 2px rgba(0,0,0,0.04)', overflow: 'hidden' }}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', minWidth: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: '12px', tableLayout: 'auto' }}>
        <thead>
          <tr ref={headRow1Ref}>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, left: 0, zIndex: 30, minWidth: 76, width: 76, textAlign: 'left', paddingLeft: 10, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Shift</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, left: 76, zIndex: 30, minWidth: 86, width: 86, textAlign: 'left', paddingLeft: 10, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Sections</th>
            <th colSpan={sectionColSpan} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, fontSize: '12px', boxShadow: `inset 0 -1px 0 ${C.border}` }}>Section Checks</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 72, width: 72, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Eff%</th>
            <th colSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 140, boxShadow: `inset 0 -1px 0 ${C.border}` }}>Weight</th>
            <th rowSpan={2} style={{ ...thBase, position: 'sticky', top: 0, zIndex: 20, minWidth: 180, borderRight: 'none', boxShadow: `inset 0 -1px 0 ${C.border}` }}>Remark</th>
          </tr>
          <tr ref={headRow2Ref}>
            {sections.map((section) => (
              <th
                key={`sec-${section}`}
                colSpan={subCols.length}
                style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: subCols.length * 60, fontSize: '13px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}
              >
                {section}
              </th>
            ))}
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 70, width: 70, fontSize: '12px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}>F</th>
            <th style={{ ...thBase, position: 'sticky', top: top2, zIndex: 20, minWidth: 70, width: 70, fontSize: '12px', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}>R</th>
          </tr>
          <tr>
            <th style={{ ...thBase, position: 'sticky', top: top3, left: 0, zIndex: 30, fontSize: '10px', color: C.textMuted, padding: '3px 4px', boxShadow: `inset 0 -1px 0 ${C.border}` }}>&nbsp;</th>
            <th style={{ ...thBase, position: 'sticky', top: top3, left: 76, zIndex: 30, fontSize: '10px', color: C.textMuted, padding: '3px 4px', boxShadow: `inset 0 -1px 0 ${C.border}` }}>&nbsp;</th>
            {sections.flatMap((section) =>
              subCols.map((sub) => (
                <th key={`sub-${section}-${sub}`} style={{ ...thBase, position: 'sticky', top: top3, zIndex: 20, minWidth: 60, padding: '4px 4px', fontSize: '12px', color: '#334155', fontWeight: 800, boxShadow: `inset 0 -1px 0 ${C.border}` }}>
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
            const timeLabels = SHIFT_HOUR_LABELS[shiftIndex] ?? [];
            const rowsInShift = 1 + shift.hours.length;
            const rowBg = SHIFT_ROW_BG[shiftIndex] ?? '#ffffff';
            const shiftBg = SHIFT_CELL_BG[shiftIndex] ?? '#f8fafc';
            const shiftColor = SHIFT_CELL_COLOR[shiftIndex] ?? C.textMain;
            const shiftBorder = SHIFT_BORDERS[shiftIndex] ?? C.border;
            return (
              <React.Fragment key={shiftLabel}>
                {/* Mould row - numeric inputs only, no defect dropdown */}
                <tr style={{ backgroundColor: rowBg }}>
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
                      verticalAlign: 'top',
                    }}
                  >
                    {shiftLabel}
                  </td>
                  <td
                    style={{
                      ...tdBase,
                      position: 'sticky',
                      left: 76,
                      zIndex: 10,
                      backgroundColor: rowBg,
                      fontWeight: 800,
                      fontSize: '13px',
                      padding: '4px 10px',
                      color: C.textMain,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    Mould
                  </td>
                  {sections.flatMap((section) =>
                    subCols.map((sub) => {
                      const k = cellKey(section, sub);
                      return (
                        <td key={`mould-${shiftIndex}-${k}`} style={{ ...tdBase, backgroundColor: rowBg }}>
                          <input
                            type="number"
                            inputMode="decimal"
                            style={numericStyle}
                            value={shift.mould[k] ?? ''}
                            onChange={(e) => onMouldCheckChange(shiftIndex, k, e.target.value)}
                            onFocus={(e) => focusInput(e.currentTarget)}
                            onBlur={(e) => blurInput(e.currentTarget)}
                            aria-label={`${shiftLabel} mould section ${section} ${sub}`}
                          />
                        </td>
                      );
                    }),
                  )}
                  <td style={{ ...tdBase, backgroundColor: rowBg }}>
                    <input
                      type="number"
                      inputMode="decimal"
                      style={numericStyle}
                      value={shift.mouldEff}
                      onChange={(e) => onMouldFieldChange(shiftIndex, 'mouldEff', e.target.value)}
                      onFocus={(e) => focusInput(e.currentTarget)}
                      onBlur={(e) => blurInput(e.currentTarget)}
                      aria-label={`${shiftLabel} mould efficiency`}
                    />
                  </td>
                  <td style={{ ...tdBase, backgroundColor: rowBg }}>
                    <input
                      type="number"
                      inputMode="decimal"
                      style={numericStyle}
                      value={shift.mouldWeightF}
                      onChange={(e) => onMouldFieldChange(shiftIndex, 'mouldWeightF', e.target.value)}
                      onFocus={(e) => focusInput(e.currentTarget)}
                      onBlur={(e) => blurInput(e.currentTarget)}
                      aria-label={`${shiftLabel} mould weight front`}
                    />
                  </td>
                  <td style={{ ...tdBase, backgroundColor: rowBg }}>
                    <input
                      type="number"
                      inputMode="decimal"
                      style={numericStyle}
                      value={shift.mouldWeightR}
                      onChange={(e) => onMouldFieldChange(shiftIndex, 'mouldWeightR', e.target.value)}
                      onFocus={(e) => focusInput(e.currentTarget)}
                      onBlur={(e) => blurInput(e.currentTarget)}
                      aria-label={`${shiftLabel} mould weight rear`}
                    />
                  </td>
                  <td style={{ ...tdBase, backgroundColor: rowBg, borderRight: 'none' }}>
                    <input
                      type="text"
                      style={textStyle}
                      value={shift.mouldRemark}
                      onChange={(e) => onMouldFieldChange(shiftIndex, 'mouldRemark', e.target.value)}
                      onFocus={(e) => focusInput(e.currentTarget)}
                      onBlur={(e) => blurInput(e.currentTarget)}
                      aria-label={`${shiftLabel} mould remark`}
                    />
                  </td>
                </tr>

                {shift.hours.map((row, hourIndex) => {
                  const isEven = hourIndex % 2 === 0;
                  const bg = isEven ? C.white : '#f8fafc';
                  const timeLabel = timeLabels[hourIndex] ?? '';
                  return (
                    <tr
                      key={`${shiftLabel}-${timeLabel}-${hourIndex}`}
                      style={{ backgroundColor: bg }}
                      onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = bg; }}
                    >
                      <td
                        style={{
                          ...tdBase,
                          position: 'sticky',
                          left: 76,
                          zIndex: 10,
                          backgroundColor: 'inherit',
                          fontWeight: 700,
                          fontSize: '12px',
                          padding: '4px 10px',
                          color: '#334155',
                          whiteSpace: 'nowrap',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {timeLabel}
                      </td>
                      {sections.flatMap((section) =>
                        subCols.map((sub) => {
                          const k = cellKey(section, sub);
                          return (
                            <td key={`hr-${shiftIndex}-${hourIndex}-${k}`} style={{ ...tdBase, backgroundColor: 'inherit' }}>
                              <DefectDropdown
                                value={row.checks[k] ?? ''}
                                onChange={(v) => onHourChange(shiftIndex, hourIndex, 'checks', v, k)}
                                defectGroups={defectGroups}
                                isLoading={defectsLoading}
                                align="center"
                              />
                            </td>
                          );
                        }),
                      )}
                      <td style={{ ...tdBase, backgroundColor: 'inherit' }}>
                        <DefectDropdown
                          value={row.eff}
                          onChange={(v) => onHourChange(shiftIndex, hourIndex, 'eff', v)}
                          defectGroups={defectGroups}
                          isLoading={defectsLoading}
                          align="center"
                        />
                      </td>
                      <td style={{ ...tdBase, backgroundColor: 'inherit' }}>
                        <DefectDropdown
                          value={row.weightF}
                          onChange={(v) => onHourChange(shiftIndex, hourIndex, 'weightF', v)}
                          defectGroups={defectGroups}
                          isLoading={defectsLoading}
                          align="center"
                        />
                      </td>
                      <td style={{ ...tdBase, backgroundColor: 'inherit' }}>
                        <DefectDropdown
                          value={row.weightR}
                          onChange={(v) => onHourChange(shiftIndex, hourIndex, 'weightR', v)}
                          defectGroups={defectGroups}
                          isLoading={defectsLoading}
                          align="center"
                        />
                      </td>
                      <td style={{ ...tdBase, backgroundColor: 'inherit', borderRight: 'none', minWidth: 180 }}>
                        <DefectDropdown
                          value={row.remark}
                          onChange={(v) => onHourChange(shiftIndex, hourIndex, 'remark', v)}
                          defectGroups={defectGroups}
                          isLoading={defectsLoading}
                          align="left"
                        />
                      </td>
                    </tr>
                  );
                })}
              </React.Fragment>
            );
          })}
        </tbody>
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
  const [appHeaderH, setAppHeaderH] = useState(64);

  useEffect(() => {
    let mounted = true;
    setDefectsLoading(true);
    qualityRepository
      .getDefects(true)
      .then((defects) => {
        if (!mounted) return;
        setDefectGroups(groupDefectsByType(defects));
      })
      .catch(() => {
        if (!mounted) return;
        setDefectGroups([]);
      })
      .finally(() => {
        if (mounted) setDefectsLoading(false);
      });
    return () => {
      mounted = false;
    };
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

  const setMachineField = (field: 'jobName' | 'date', value: string) => {
    setFormData((prev) => ({
      ...prev,
      [activeMachine]: { ...prev[activeMachine], [field]: value },
    }));
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleMouldCheckChange = (shiftIndex: number, key: string, value: string) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, i) => {
        if (i !== shiftIndex) return shift;
        return { ...shift, mould: { ...shift.mould, [key]: value } };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleMouldFieldChange = (
    shiftIndex: number,
    field: 'mouldEff' | 'mouldWeightF' | 'mouldWeightR' | 'mouldRemark',
    value: string,
  ) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, i) => {
        if (i !== shiftIndex) return shift;
        return { ...shift, [field]: value };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleHourChange = (
    shiftIndex: number,
    hourIndex: number,
    field: 'checks' | 'eff' | 'weightF' | 'weightR' | 'remark',
    value: string,
    checkKey?: string,
  ) => {
    setFormData((prev) => {
      const machine = prev[activeMachine];
      const shifts = machine.shifts.map((shift, si) => {
        if (si !== shiftIndex) return shift;
        const hours = shift.hours.map((row, hi) => {
          if (hi !== hourIndex) return row;
          if (field === 'checks' && checkKey) {
            return { ...row, checks: { ...row.checks, [checkKey]: value } };
          }
          if (field === 'eff') return { ...row, eff: value };
          if (field === 'weightF') return { ...row, weightF: value };
          if (field === 'weightR') return { ...row, weightR: value };
          return { ...row, remark: value };
        });
        return { ...shift, hours };
      });
      return { ...prev, [activeMachine]: { ...machine, shifts } };
    });
    setSaveStatus({ kind: 'idle', message: '' });
  };

  const handleSaveDraft = () => {
    setSaveStatus({
      kind: 'draft',
      message: `Draft saved for Machine ${activeMachine} (local session).`,
    });
  };

  const handleSubmit = () => {
    setSaveStatus({
      kind: 'submitted',
      message: `Report submitted for Machine ${activeMachine} (local session).`,
    });
  };

  return (
    <div className="p-4 md:p-6 max-w-[1800px] mx-auto animate-in fade-in duration-200" style={{ height: `calc(100vh - ${appHeaderH}px)` }}>
      <div className="h-full min-h-0 flex flex-col bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
        {/* Locked toolbar (top) */}
        <div className="shrink-0 bg-white border-b border-slate-200">
          <div className="px-4 md:px-5 pt-3 border-b border-slate-200 bg-white">
            <div className="flex items-center gap-1 overflow-x-auto">
              {TOP_TABS.map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`relative px-4 py-2.5 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors ${
                      active
                        ? 'border-blue-700 text-blue-700'
                        : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p-4 md:p-5 space-y-4 bg-white">
            {activeTab === 'hot-end' && (
              <div className="space-y-4">
                <div className="flex items-center gap-2 flex-wrap">
                  {MACHINES.map((m) => {
                    const active = activeMachine === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setActiveMachine(m)}
                        className={`px-4 py-2 rounded-lg text-sm font-semibold border transition-colors ${
                          active
                            ? 'bg-blue-700 text-white border-blue-700 shadow-sm'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
                        }`}
                        aria-pressed={active}
                      >
                        Machine {m}
                      </button>
                    );
                  })}
                </div>

                <div className="bg-slate-50/60 border border-slate-200 rounded-lg p-3 md:p-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl flex-1">
                      <label className="block">
                        <span className="block text-xs font-bold text-slate-700 mb-1">Job Name</span>
                        <input
                          type="text"
                          value={currentMachineData.jobName}
                          onChange={(e) => setMachineField('jobName', e.target.value)}
                          placeholder="Enter job name"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 placeholder:text-slate-400 placeholder:font-normal outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        />
                      </label>
                      <label className="block">
                        <span className="block text-xs font-bold text-slate-700 mb-1">Date</span>
                        <input
                          type="date"
                          value={currentMachineData.date}
                          onChange={(e) => setMachineField('date', e.target.value)}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        />
                      </label>
                    </div>

                    <div className="flex flex-col items-start lg:items-end gap-1.5">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleSaveDraft}
                          className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
                        >
                          Save draft
                        </button>
                        <button
                          type="button"
                          onClick={handleSubmit}
                          className="inline-flex items-center justify-center rounded-lg border border-blue-700 bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 transition-colors shadow-sm"
                        >
                          Submit report
                        </button>
                      </div>
                      {saveStatus.kind !== 'idle' && (
                        <p
                          className={`text-xs font-semibold ${
                            saveStatus.kind === 'submitted' ? 'text-emerald-700' : 'text-slate-600'
                          }`}
                          role="status"
                          aria-live="polite"
                        >
                          {saveStatus.message}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'machine-view' && (
              <div className="pt-1">
                <p className="text-sm font-semibold text-slate-700">Machine View</p>
                <p className="text-xs text-slate-500 mt-0.5">Select a tab to configure this view.</p>
              </div>
            )}

            {activeTab === 'cold-end' && (
              <div className="pt-1">
                <p className="text-sm font-semibold text-slate-700">Cold End Inspection</p>
                <p className="text-xs text-slate-500 mt-0.5">Select a tab to configure this view.</p>
              </div>
            )}
          </div>
        </div>

        {/* Scroll area (only table rows/content scroll) */}
        <div className="flex-1 min-h-0 overflow-auto p-4 md:p-5 bg-slate-50/30">
          {activeTab === 'machine-view' && (
            <EmptyState
              title="Machine View"
              description="This view is reserved for a machine-wise inspection overview. Configure machine cards, status summaries, and navigation shortcuts here when the data model is ready."
            />
          )}

          {activeTab === 'cold-end' && (
            <EmptyState
              title="Cold End Inspection"
              description="This view is reserved for cold end inspection records. Configure inspection checkpoints, defect logging, and review workflows here when the cold end module is defined."
            />
          )}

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
