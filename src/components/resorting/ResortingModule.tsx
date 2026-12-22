import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, CornerDownRight, Download, Package, Plus, Printer, RefreshCw, Save, Search, Trash2, X } from 'lucide-react';
import { toast, Toaster } from 'sonner';
import {
  repackingRepository,
  RepackingNumberingEntry,
  RepackingSqcQcHoldEntry,
  BottleNameItem,
  ResortingLogRecord,
  ResortingLogSaveItem,
  PackingConversionLegPayload,
  PackingConversionRecord,
  EntryDayPayload,
  PdiRecord,
  RepackingEntryRecord,
  ReturnedStockRecord,
} from '../../services/repackingRepository';
import {
  qualityRepository,
} from '../../services/qualityRepository';
import { planningRepository } from '../../services/planningRepository';
import { useERP } from '../../context/ERPContext';
import { useAuth, MODULES } from '../../context/AuthContext';
import {
  groupDefectsByType,
  styleForDefectCategory,
  type DefectGroup,
} from '../../utils/defectCategories';

import {
  MACHINE_NUMBERS,
  MachineNo,
  ResortingKind,
  ROMAN_SHIFT,
  asNum,
  asText,
  blankOr,
  dedupe,
  dedupeById,
  isPersistedInputRow,
  toDisplayDate,
  isValidIso,
  localIsoDate,
  todayIsoDate,
  normalizeIsoDate,
  parseLocalDayParts,
  localDayStart,
  localDayEnd,
  matchesDateRange,
  normalizedDateMs,
  shiftIsoByDays,
  MergedGroupRow,
  QcHoldGroupRow,
  ResortingDetailRow,
  ProgressSnapshot,
  ChildProgressState,
  InputContinuationState,
  detailRowFromSqcGroup,
  detailRowFromQcGroup,
  detailRowFromNumberingGroup,
  jobIdForDisplay,
  bottleNameWithJobId,
  DefectTags,
  ReportSubTab,
  ResortingReportsSection,
  useResortingReportsData,
  exportResortingReportToExcel,
} from './Reports';

/**
 * Resorting Module — classic, print-friendly SQC / QC HOLD / NUMBERING sheets.
 *
 * The view opens directly on the LIVE report built from the same saved entries
 * the Quality Module uses, via repackingRepository. Three header tabs switch
 * between the SQC / QC HOLD / NUMBERING sheets, each rendered full-width with
 * every pending entry across all dates. All progress is tracked in packs.
 */

type CategoryKind =
  | ResortingKind
  | 'pdi'
  | 'packingConversion'
  | 'repacking'
  | 'rfc'
  | 'report';
const isResortingKind = (kind: CategoryKind): kind is ResortingKind =>
  kind === 'sqc' || kind === 'qc' || kind === 'numbering';
/** Local input sheets that keep a working copy until the user clicks Save. */
type InputSheetKind = 'pdi' | 'packingConversion' | 'repacking' | 'rfc';
type RepackingEntry = RepackingSqcQcHoldEntry | RepackingNumberingEntry;

/** Row-id prefix used by each input sheet (see the empty*Row factories). */
const INPUT_SHEET_ID_PREFIX: Record<InputSheetKind, string> = {
  pdi: 'pdi-',
  packingConversion: 'rpk-',
  repacking: 'rep-',
  rfc: 'rfc-',
};

/**
 * Defect picker popover, matching the SQC / QC HOLD sheet interaction.
 * Category styles and grouping come from the shared defect master so `Other`
 * and future database categories render without hardcoded item lists.
 */
const DefectDropdown: React.FC<{
  isOpen: boolean;
  onToggle: (open: boolean) => void;
  selected: string[];
  onChange: (v: string[]) => void;
  defectGroups: DefectGroup[];
  isLoading?: boolean;
  disabled?: boolean;
  triggerClassName?: string;
  openTriggerClassName?: string;
}> = ({
  isOpen,
  onToggle,
  selected,
  onChange,
  defectGroups,
  isLoading = false,
  disabled = false,
  triggerClassName,
  openTriggerClassName,
}) => {
  const [search, setSearch] = useState('');
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
    flip: boolean;
  }>({ left: 0, width: 280, maxHeight: 320, flip: false });

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      onToggle(false);
      return;
    }
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const flip = spaceBelow < 330 && spaceAbove > spaceBelow;
    const popoverWidth = Math.min(280, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - popoverWidth - 8));
    const maxHeight = Math.min(320, Math.max(160, flip ? spaceAbove - 16 : spaceBelow - 16));

    setCoords({
      top: flip ? undefined : rect.bottom + 4,
      bottom: flip ? window.innerHeight - rect.top + 4 : undefined,
      left,
      width: popoverWidth,
      maxHeight,
      flip,
    });
  }, [onToggle]);

  useEffect(() => {
    if (!isOpen) {
      setSearch('');
      return;
    }
    updatePosition();
    const handleScroll = (e: Event) => {
      if (popoverRef.current && popoverRef.current.contains(e.target as Node)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current && triggerRef.current.contains(target)) return;
      if (popoverRef.current && popoverRef.current.contains(target)) return;
      onToggle(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onToggle(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onToggle]);

  const toggleItem = (item: string) => {
    if (disabled) return;
    onChange(selected.includes(item) ? selected.filter((x) => x !== item) : [...selected, item]);
  };

  const q = search.toLowerCase();
  const filtered = defectGroups
    .map((g) => ({
      ...g,
      items: g.items.filter((d) => d.toLowerCase().includes(q)),
    }))
    .filter((g) => g.items.length > 0);

  const visible = selected;
  const chipElements = visible.map((d) => {
    const grp = defectGroups.find((g) => g.items.includes(d))?.group;
    const s = styleForDefectCategory(grp);
    return (
      <span
        key={d}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '2px',
          backgroundColor: s.bg,
          color: s.color,
          border: `1px solid ${s.border}`,
          borderRadius: '3px',
          padding: '0 4px',
          fontSize: '10px',
          fontWeight: 500,
          lineHeight: '18px',
          height: '18px',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
        title={d}
      >
        <span>{d}</span>
        <span
          onMouseDown={(e) => {
            e.stopPropagation();
            toggleItem(d);
          }}
          style={{ cursor: 'pointer', lineHeight: 1, opacity: 0.7, fontSize: '11px', marginLeft: '1px' }}
        >
          ×
        </span>
      </span>
    );
  });

  return (
    <div style={{ position: 'relative', width: '100%', minWidth: 0 }}>
      <div
        ref={triggerRef}
        onClick={() => {
          if (!disabled) onToggle(!isOpen);
        }}
        title={selected.length > 0 ? selected.join(', ') : (isLoading ? 'Loading defects...' : 'Click to select defects')}
        className={
          triggerClassName
            ? `${triggerClassName}${isOpen && openTriggerClassName ? ` ${openTriggerClassName}` : ''}`
            : undefined
        }
        style={triggerClassName ? undefined : {
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '2px 3px',
          minHeight: '24px',
          padding: '1px 5px',
          border: `1px solid ${isOpen ? '#2563eb' : '#cbd5e1'}`,
          borderRadius: '4px',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          backgroundColor: '#ffffff',
          boxShadow: isOpen ? '0 0 0 2px #dbeafe' : 'none',
          transition: 'border-color 0.15s',
          boxSizing: 'border-box',
          overflow: 'hidden',
        }}
      >
        {selected.length === 0 ? (
          triggerClassName ? (
            <span className="truncate text-xs font-normal text-slate-700">
              {isLoading ? 'Loading defects...' : 'Select defects'}
            </span>
          ) : (
            <span style={{ fontSize: '11px', color: '#94a3b8', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {isLoading ? 'Loading defects...' : 'Select defects'}
            </span>
          )
        ) : triggerClassName ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {chipElements}
          </div>
        ) : (
          <>{chipElements}</>
        )}
        <span
          className={triggerClassName ? 'ml-auto shrink-0 pl-1 text-slate-400' : undefined}
          style={triggerClassName ? undefined : { marginLeft: 'auto', color: '#94a3b8', fontSize: '10px', paddingLeft: '4px', flexShrink: 0 }}
        >
          ▾
        </span>
      </div>

      {isOpen &&
        createPortal(
          <div
            ref={popoverRef}
            style={{
              position: 'fixed',
              top: coords.top !== undefined ? `${coords.top}px` : 'auto',
              bottom: coords.bottom !== undefined ? `${coords.bottom}px` : 'auto',
              left: `${coords.left}px`,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
              zIndex: 99999,
              backgroundColor: '#ffffff',
              border: '1px solid #cbd5e1',
              borderRadius: '7px',
              boxShadow: '0 12px 32px rgba(15, 23, 42, 0.2), 0 2px 6px rgba(0, 0, 0, 0.08)',
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              overflow: 'hidden',
            }}
          >
            <div style={{ padding: '8px 10px', borderBottom: '1px solid #f1f5f9', flexShrink: 0 }}>
              <input
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search defects..."
                disabled={disabled}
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
                        zIndex: 1,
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
                          onMouseEnter={(e) => {
                            if (!checked) e.currentTarget.style.backgroundColor = '#f8fafc';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.backgroundColor = checked ? '#f8faff' : 'transparent';
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleItem(item)}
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
            <div
              style={{
                padding: '6px 10px',
                borderTop: '1px solid #f1f5f9',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexShrink: 0,
                backgroundColor: '#ffffff',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '11px', color: '#64748b' }}>
                  {selected.length} {selected.length === 1 ? 'defect' : 'defects'} selected
                </span>
                {selected.length > 0 && (
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      onChange([]);
                    }}
                    style={{
                      fontSize: '11px',
                      color: '#dc2626',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      padding: '0',
                      fontWeight: 500,
                    }}
                  >
                    Clear all
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => onToggle(false)}
                style={{
                  fontSize: '11px',
                  color: '#ffffff',
                  backgroundColor: '#2563eb',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '3px 10px',
                  cursor: 'pointer',
                  fontWeight: 600,
                }}
              >
                Done
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

/** Cell wrapper for the multi-select DefectDropdown popover. */
const CellDefectsDropdown: React.FC<{
  cellKey: string;
  activeOpenKey: string | null;
  onToggleOpen: (k: string | null) => void;
  value: string;
  onChange: (v: string) => void;
  defectGroups: DefectGroup[];
  isLoading?: boolean;
  disabled?: boolean;
  triggerClassName?: string;
  openTriggerClassName?: string;
}> = ({
  cellKey,
  activeOpenKey,
  onToggleOpen,
  value,
  onChange,
  defectGroups,
  isLoading,
  disabled = false,
  triggerClassName,
  openTriggerClassName,
}) => {
  const isOpen = activeOpenKey === cellKey;
  const selected = useMemo(() => {
    return value ? value.split(',').map((s) => s.trim()).filter(Boolean) : [];
  }, [value]);

  const handleChange = (items: string[]) => {
    if (disabled) return;
    onChange(items.join(', '));
  };

  const handleToggle = (open: boolean) => {
    if (disabled) return;
    onToggleOpen(open ? cellKey : null);
  };

  return (
    <DefectDropdown
      isOpen={isOpen}
      onToggle={handleToggle}
      selected={selected}
      onChange={handleChange}
      defectGroups={defectGroups}
      isLoading={isLoading}
      disabled={disabled}
      triggerClassName={triggerClassName}
      openTriggerClassName={openTriggerClassName}
    />
  );
};

/** A rendered continuation row plus its derived opening and leaf balance. */
interface InputContinuationRow extends InputContinuationState {
  key: string;
  depth: number;
  openingCartons: number;
  balance: number;
}

/** Clean snapshot of one input sheet: row fields plus continuation state. */
interface InputSheetBaseline {
  rows: string;
  continuation: string;
  /** Packing Conversion only: manual split rows + bottle-based auto continuations. */
  extras?: string;
}

const defaultInputContinuation = (): InputContinuationState => ({
  date: todayIsoDate(),
  okQty: 0,
  rejected: 0,
  remarks: '',
});

/** Stable, kind-scoped view of the continuation state for dirty comparisons. */
const continuationRowsForKind = (
  all: Record<string, InputContinuationState>,
  kind: InputSheetKind
): Array<[string, InputContinuationState]> => {
  const prefix = INPUT_SHEET_ID_PREFIX[kind];
  return Object.keys(all)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => [key, all[key]]);
};

const continuationSnapshot = (
  all: Record<string, InputContinuationState>,
  kind: InputSheetKind
): string => JSON.stringify(continuationRowsForKind(all, kind));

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

/** Keep the first occurrence of each kind + source key without mutating. */
const dedupeReportRows = <T extends { kind: string; sourceKey: string }>(rows: T[]): T[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.kind}|${row.sourceKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

interface DetailColumn {
  label: string;
  width: string;
  /** Leading checkbox column in the editable input sheets. */
  checkbox?: boolean;
}

interface AllDataHeaderFilters {
  fromDate: string;
  toDate: string;
  mcNos: string[];
  bottleName: string;
  shifts: string[];
  defects: string[];
  mould: string;
  section: string;
}

const ALL_DATA_CONTROL_CLASS =
  'h-7 rounded-md border border-slate-300 bg-white px-2 text-xs font-normal font-[inherit] text-slate-700 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';

/**
 * Presentation-only column model for the detail grids. The <colgroup> is the
 * only width source. Remarks is deliberately compact; Resorting Date sits
 * immediately after Cav. and carries the existing per-row date state.
 */
const DETAIL_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'MC No', width: '4%' },
  { label: 'Bottle Name', width: '11%' },
  { label: 'Date', width: '6%' },
  { label: 'Shift', width: '3.5%' },
  { label: 'Lot', width: '3%' },
  { label: 'Pack Type', width: '3.8%' },
  { label: 'Pack Size', width: '3.8%' },
  { label: 'Cartons', width: '4%' },
  { label: 'Bottles', width: '4.5%' },
  { label: 'Defects', width: '11.75%' },
  { label: 'Mould', width: '4.5%' },
  { label: 'Section', width: '4.5%' },
  { label: 'Resorting Date', width: '8%' },
  { label: 'OK Qty', width: '4.5%' },
  { label: 'Rejected', width: '4.5%' },
  { label: 'Balance', width: '4.5%' },
  { label: 'Balance Qty', width: '5%' },
  { label: 'Remarks', width: '9.15%' },
];

const NUMBERING_TABLE_COLUMNS: DetailColumn[] = DETAIL_TABLE_COLUMNS
  .filter((column) => column.label !== 'Lot')
  .map((column) => {
    if (column.label === 'Bottle Name') return { ...column, width: '13%' };
    if (column.label === 'Defects') return { ...column, width: '12.75%' };
    return column;
  });

const EXPORT_COLUMN_WIDTHS: Record<string, number> = {
  'MC No': 11,
  Date: 12,
  'Bottle Name': 18,
  Shift: 8,
  Lot: 8,
  'Pack Type': 10,
  'Pack Size': 9,
  Cartons: 9,
  Bottles: 10,
  Defects: 30,
  Mould: 11,
  Section: 11,
  'Resorting Date': 16,
  'OK Qty': 11,
  Rejected: 11,
  Balance: 11,
  'Balance Qty': 12,
  Remarks: 16,
};

const PDI_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'Complete', width: '60px', checkbox: true },
  { label: 'Date', width: '110px' },
  { label: 'Batch ID', width: '105px' },
  { label: 'Bottle Name', width: '150px' },
  { label: 'Pack Type', width: '62px' },
  { label: 'Pack Size', width: '58px' },
  { label: 'Cartons', width: '65px' },
  { label: 'Bottles', width: '75px' },
  { label: 'Defects', width: '240px' },
  { label: 'Resorting Date', width: '115px' },
  { label: 'OK Qty (Cartons)', width: '80px' },
  { label: 'Rejected (Cartons)', width: '80px' },
  { label: 'Balance (Cartons)', width: '80px' },
  { label: 'Balance Qty', width: '80px' },
  { label: 'Remarks', width: '33px' },
];

const PACKING_CONVERSION_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'Complete', width: '60px', checkbox: true },
  { label: 'Date', width: '115px' },
  { label: 'Batch ID', width: '110px' },
  { label: 'Bottle Name', width: '160px' },
  { label: 'Pack Type', width: '62px' },
  { label: 'Pack Size', width: '58px' },
  { label: 'Cartons', width: '70px' },
  { label: 'Bottles', width: '80px' },
  { label: '', width: '58px' },
  { label: 'Repack Size', width: '62px' },
  { label: 'Repack Type', width: '64px' },
  { label: 'Repack Cartons', width: '90px' },
  { label: 'OK Qty (Bottles)', width: '95px' },
  { label: 'Rejected (Bottles)', width: '100px' },
  { label: 'Balance (Bottles)', width: '100px' },
  { label: 'Balance Qty', width: '90px' },
  { label: 'Remark', width: '150px' },
];

const RFC_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'Complete', width: '60px', checkbox: true },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '180px' },
  { label: 'Pack Type', width: '62px' },
  { label: 'Pack Size', width: '58px' },
  { label: 'Cartons', width: '80px' },
  { label: 'Bottles', width: '85px' },
  { label: 'Defects', width: '240px' },
  { label: 'Resorting Date', width: '135px' },
  { label: 'OK Qty (Cartons)', width: '95px' },
  { label: 'Rejected (Cartons)', width: '95px' },
  { label: 'Balance (Cartons)', width: '95px' },
  { label: 'Balance Qty', width: '90px' },
  { label: 'Remarks', width: '160px' },
];

const REPACKING_TABLE_COLUMNS: DetailColumn[] = [
  { label: 'Complete', width: '60px', checkbox: true },
  { label: 'Date', width: '125px' },
  { label: 'Batch ID', width: '120px' },
  { label: 'Bottle Name', width: '180px' },
  { label: 'Pack Type', width: '62px' },
  { label: 'Pack Size', width: '58px' },
  { label: 'Cartons', width: '80px' },
  { label: 'Bottles', width: '85px' },
  { label: 'Resorting Date', width: '135px' },
  { label: 'OK Qty (Cartons)', width: '95px' },
  { label: 'Rejected (Cartons)', width: '95px' },
  { label: 'Balance (Cartons)', width: '95px' },
  { label: 'Balance Qty', width: '90px' },
  { label: 'Remarks', width: '160px' },
];

/** Narrowest width at which every declared column keeps its requested size. */
const inputSheetMinWidth = (columns: DetailColumn[], showDeleteColumn = false): number =>
  columns.reduce((total, column) => total + (parseInt(column.width, 10) || 0), 0) +
  (showDeleteColumn ? 36 : 0);

// ─── Small value helpers ────────────────────────────────────────────────────
/** Bottles = Pack Size × Cartons; blank until both inputs have a value. */
const autoBottlesFor = (packSize: string, cartons: string): string => {
  if (packSize.trim() === '' || cartons.trim() === '') return '';
  return String(Math.max(0, asNum(packSize)) * Math.max(0, asNum(cartons)));
};
const autoCartonBalance = (cartons: string, okQty: string, rejected: string): string => {
  if (cartons.trim() === '') return '';
  return String(Math.max(0, asNum(cartons) - asNum(okQty) - asNum(rejected)));
};
const autoCartonBalanceQty = (packSize: string, balance: string): string => {
  if (packSize.trim() === '' || balance.trim() === '') return '';
  return String(Math.max(0, asNum(packSize)) * Math.max(0, asNum(balance)));
};
/**
 * OK Qty + Rejected may never exceed the carton total. When a carton field is
 * lowered below an existing split, clamp the two quantities so the invariant
 * always holds; a blank total leaves the entered values untouched.
 */
const clampCartonSplit = (
  cartonTotal: number,
  okQty: number,
  rejected: number
): { ok: number; rejected: number } => {
  const max = Math.max(0, cartonTotal);
  const ok = Math.max(0, okQty);
  const rej = Math.max(0, rejected);
  if (ok + rej <= max) return { ok, rejected: rej };
  if (ok >= max) return { ok: max, rejected: 0 };
  return { ok, rejected: Math.max(0, max - ok) };
};
/** Pack type is optional on older saved rows, so keep the fallback clean. */
const packTypeOf = (entry: RepackingEntry): string =>
  asText(entry.pack_type) ||
  asText((entry as RepackingEntry & { packing_type?: unknown }).packing_type);
const asArray = <T,>(value: unknown): T[] => {
  if (Array.isArray(value)) return value as T[];
  if (!value || typeof value !== 'object') return [];
  const obj = value as Record<string, unknown>;
  for (const key of ['items', 'rows', 'data', 'records', 'results']) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) return candidate as T[];
    if (candidate && typeof candidate === 'object') {
      const nested = candidate as Record<string, unknown>;
      for (const innerKey of ['items', 'rows', 'records', 'results']) {
        if (Array.isArray(nested[innerKey])) return nested[innerKey] as T[];
      }
    }
  }
  return [];
};

const errorMessageOf = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message.trim() ? err.message.trim() : fallback;

const stripPcsFromSourceKey = (sourceKey: string): string | null => {
  const parts = sourceKey.split('|');
  if (parts.length < 10) return null;
  return [...parts.slice(0, 6), ...parts.slice(7)].join('|');
};

/**
 * Reconcile persisted resorting logs with current 9-part detail rows:
 * - Exact 9-part DB records always take precedence over legacy 8-part records.
 * - A legacy 8-part record is only mapped to a 9-part sourceKey when
 *   unambiguous AND no exact 9-part chain exists for that target key.
 * - Deduplicates by (kind, resolved source_key, depth) so stale legacy rows
 *   never overwrite newly saved values.
 */
const reconcileResortingRecords = (
  records: ResortingLogRecord[],
  details: ReadonlyArray<ResortingDetailRow>
): ResortingLogRecord[] => {
  const exactDetailKeys = new Set(details.map((d) => `${d.kind}|${d.sourceKey}`));
  const detailsByLegacyKey = new Map<string, ResortingDetailRow[]>();
  for (const detail of details) {
    const legacy = stripPcsFromSourceKey(detail.sourceKey);
    if (!legacy) continue;
    const key = `${detail.kind}|${legacy}`;
    const list = detailsByLegacyKey.get(key) ?? [];
    list.push(detail);
    detailsByLegacyKey.set(key, list);
  }

  const exactSavedKindKeys = new Set<string>();
  const legacyDepthZeroByKindKey = new Map<string, ResortingLogRecord>();
  for (const rec of records) {
    const kindKey = `${rec.kind}|${rec.source_key}`;
    if (exactDetailKeys.has(kindKey)) {
      exactSavedKindKeys.add(kindKey);
    } else if (rec.depth === 0) {
      legacyDepthZeroByKindKey.set(kindKey, rec);
    }
  }

  const resolved: ResortingLogRecord[] = [];
  const seenDepthKeys = new Set<string>();

  for (const rec of records) {
    const kindKey = `${rec.kind}|${rec.source_key}`;
    if (!exactDetailKeys.has(kindKey)) continue;
    const depthKey = `${kindKey}|${rec.depth}`;
    if (seenDepthKeys.has(depthKey)) continue;
    seenDepthKeys.add(depthKey);
    resolved.push({
      ...rec,
      resorting_date: normalizeIsoDate(rec.resorting_date) || asText(rec.resorting_date),
    });
  }

  for (const rec of records) {
    const kindKey = `${rec.kind}|${rec.source_key}`;
    if (exactDetailKeys.has(kindKey)) continue;
    const candidates = detailsByLegacyKey.get(kindKey);
    let targetSourceKey = rec.source_key;
    if (candidates && candidates.length > 0) {
      if (candidates.length === 1) {
        targetSourceKey = candidates[0].sourceKey;
      } else {
        const depthZero = legacyDepthZeroByKindKey.get(kindKey);
        if (depthZero) {
          const openingMatches = candidates.filter((c) => c.packs === depthZero.opening_packs);
          if (openingMatches.length === 1) {
            targetSourceKey = openingMatches[0].sourceKey;
          }
        }
      }
    }
    const targetKindKey = `${rec.kind}|${targetSourceKey}`;
    if (targetSourceKey !== rec.source_key && exactSavedKindKeys.has(targetKindKey)) {
      continue;
    }
    const depthKey = `${targetKindKey}|${rec.depth}`;
    if (seenDepthKeys.has(depthKey)) continue;
    seenDepthKeys.add(depthKey);
    resolved.push({
      ...rec,
      source_key: targetSourceKey,
      resorting_date: normalizeIsoDate(rec.resorting_date) || asText(rec.resorting_date),
    });
  }

  return resolved;
};

const shallowEqualRecord = (
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
};

/** Entry date for the new Date column; blank when a legacy row has no date. */
const formatEntryDate = (iso: string): string => {
  const normalized = normalizeIsoDate(iso);
  return normalized ? toDisplayDate(normalized) : asText(iso);
};

/**
 * Packing Conversion is bottle-based: repack cartons are converted into
 * bottles with the effective repack size (falling back to the source pack
 * size). The result is always capped at the bottles entering the leg.
 */
interface PackingLegCalc {
  openingBottles: number;
  effectiveRepackSize: number;
  repackCartons: number;
  rejectedBottles: number;
  repackedBottles: number;
  okBottles: number;
  balanceBottles: number;
  over: boolean;
}

const packingEffectiveRepackSize = (repackSize: string, packSize: string): number => {
  const size = asNum(repackSize);
  return size > 0 ? size : Math.max(0, asNum(packSize));
};

const calcPackingLeg = (
  openingBottles: number,
  repackSize: string,
  packSize: string,
  repackCartons: string,
  rejected: string
): PackingLegCalc => {
  const opening = Math.max(0, openingBottles);
  const effective = packingEffectiveRepackSize(repackSize, packSize);
  const rawRejected = Math.max(0, asNum(rejected));
  const rawRepacked = Math.max(0, asNum(repackCartons)) * effective;
  const over = rawRepacked + rawRejected > opening + 1e-9;
  let rejectedBottles = Math.min(rawRejected, opening);
  let cartons = Math.max(0, asNum(repackCartons));
  if (over) {
    const available = Math.max(0, opening - rejectedBottles);
    if (effective > 0 && rawRepacked > available) {
      cartons = Math.min(cartons, Math.floor(available / effective));
    }
  }
  const repacked = cartons * effective;
  return {
    openingBottles: opening,
    effectiveRepackSize: effective,
    repackCartons: cartons,
    rejectedBottles,
    repackedBottles: repacked,
    okBottles: repacked,
    balanceBottles: Math.max(0, opening - repacked - rejectedBottles),
    over,
  };
};

/** Current local date in the same DD.MM.YYYY format as the report header. */
const todayDisplayDate = (): string => {
  const now = new Date();
  return `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()}`;
};
const isoDateDaysAgo = (days: number): string => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return localIsoDate(date);
};
/** Calendar months before today, clamping month-end days (e.g. Aug 31 -> Jun 30). */
const isoCalendarMonthsAgo = (months: number, base: Date = new Date()): string => {
  const targetFirst = new Date(base.getFullYear(), base.getMonth() - months, 1);
  const targetYear = targetFirst.getFullYear();
  const targetMonth = targetFirst.getMonth();
  const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  return localIsoDate(new Date(targetYear, targetMonth, Math.min(base.getDate(), daysInMonth)));
};
const defaultAllDataFilters = (): AllDataHeaderFilters => ({
  fromDate: isoCalendarMonthsAgo(2),
  toDate: todayIsoDate(),
  mcNos: [],
  bottleName: '',
  shifts: [],
  defects: [],
  mould: '',
  section: '',
});

/** Compare two dates newest-first by normalized calendar day (invalid/blank last). */
const compareNormalizedDatesDesc = (aDate: string, bDate: string): number => {
  const aMs = normalizedDateMs(aDate);
  const bMs = normalizedDateMs(bDate);
  if (aMs === null && bMs === null) return 0;
  if (aMs === null) return 1;
  if (bMs === null) return -1;
  return bMs - aMs;
};

const compareAllDataReportRows = (
  a: {
    productionDate: string;
    bottleName: string;
    shift: number;
    packType: string;
    pcsPerPack: number;
    jobId: string;
    sourceKey: string;
  },
  b: {
    productionDate: string;
    bottleName: string;
    shift: number;
    packType: string;
    pcsPerPack: number;
    jobId: string;
    sourceKey: string;
  }
): number => {
  const dateCmp = compareNormalizedDatesDesc(a.productionDate, b.productionDate);
  if (dateCmp !== 0) return dateCmp;
  const shiftCmp = (a.shift || 0) - (b.shift || 0);
  if (shiftCmp !== 0) return shiftCmp;
  const bottleCmp = a.bottleName.localeCompare(b.bottleName, undefined, { sensitivity: 'base' });
  if (bottleCmp !== 0) return bottleCmp;
  const packTypeCmp = a.packType.localeCompare(b.packType, undefined, { sensitivity: 'base' });
  if (packTypeCmp !== 0) return packTypeCmp;
  const pcsCmp = (b.pcsPerPack || 0) - (a.pcsPerPack || 0);
  if (pcsCmp !== 0) return pcsCmp;
  const idCmp = a.jobId.localeCompare(b.jobId);
  if (idCmp !== 0) return idCmp;
  return a.sourceKey.localeCompare(b.sourceKey);
};

const compareDetailDisplayOrder = (
  a: {
    productionDate: string;
    bottleName: string;
    shift: number;
    packType: string;
    pcsPerPack: number;
    baseSourceKey: string;
    depth: number;
  },
  b: {
    productionDate: string;
    bottleName: string;
    shift: number;
    packType: string;
    pcsPerPack: number;
    baseSourceKey: string;
    depth: number;
  }
): number => {
  const dateCmp = compareNormalizedDatesDesc(a.productionDate, b.productionDate);
  if (dateCmp !== 0) return dateCmp;
  const bottleCmp = a.bottleName.localeCompare(b.bottleName, undefined, { sensitivity: 'base' });
  if (bottleCmp !== 0) return bottleCmp;
  const shiftCmp = (a.shift || 0) - (b.shift || 0);
  if (shiftCmp !== 0) return shiftCmp;
  const packTypeCmp = a.packType.localeCompare(b.packType, undefined, { sensitivity: 'base' });
  if (packTypeCmp !== 0) return packTypeCmp;
  const pcsCmp = (b.pcsPerPack || 0) - (a.pcsPerPack || 0);
  if (pcsCmp !== 0) return pcsCmp;
  const keyCmp = a.baseSourceKey.localeCompare(b.baseSourceKey);
  if (keyCmp !== 0) return keyCmp;
  return a.depth - b.depth;
};

const compareAllDataInputRows = <T extends { id: string; date: string; batchId?: string }>(
  a: T,
  b: T
): number => {
  const dateCmp = compareNormalizedDatesDesc(a.date, b.date);
  if (dateCmp !== 0) return dateCmp;
  const batchCmp = (a.batchId ?? '').localeCompare(b.batchId ?? '');
  if (batchCmp !== 0) return batchCmp;
  return a.id.localeCompare(b.id);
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
const entryQty = (entry: RepackingEntry): number =>
  asNum(entry.cartons) * asNum(entry.pcs_per_pack);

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
  pcsPerPack: number,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `${productionDate}|${machineNo}|${bottleName.toLowerCase()}|${shift}|` +
  `${lotNo.toLowerCase()}|${pcsPerPack}|${packType.toLowerCase()}|${reasonKey}|${cavKey}`;

/**
 * DB identity: the exact merged-row key plus a kind prefix so an
 * SQC row and a QC HOLD row with identical visible values never collide.
 */
const sqcBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  pcsPerPack: number,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `sqc|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey)}`;

/** Equivalent identity for QC HOLD rows (defects + mould fill Reason + Cav.). */
const qcBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  pcsPerPack: number,
  packType: string,
  defectsKey: string,
  mouldKey: string
): string =>
  `qc|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, pcsPerPack, packType, defectsKey, mouldKey)}`;

/** Equivalent identity for Numbering rows from the Quality Module's tab. */
const numberingBatchSourceKey = (
  originDate: string,
  machineNo: MachineNo,
  bottleName: string,
  shift: number,
  lotNo: string,
  pcsPerPack: number,
  packType: string,
  reasonKey: string,
  cavKey: string
): string =>
  `numbering|${mergedRowKey(originDate, machineNo, bottleName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey)}`;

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
  --prm-toolbar-top: 64px;
  --prm-filter-top: 124px;
  --prm-sticky-th-top: 174px;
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
  top: var(--prm-toolbar-top);
  z-index: 30;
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
  box-shadow: 0 -20px 0 #f8fafc, 0 1px 2px rgba(15, 23, 42, 0.05);
}
.prm-filter-bar {
  position: sticky;
  top: var(--prm-filter-top);
  z-index: 25;
  background: #ffffff;
  box-shadow: -24px 0 0 #ffffff, 24px 0 0 #ffffff, 0 -22px 0 #ffffff, 0 2px 0 #ffffff, 0 1px 2px rgba(15, 23, 42, 0.05);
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
/* Compact + / − controls for Packing Conversion split legs. */
.prm-split-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 18px; padding: 0; border-radius: 3px;
  border: 1px solid #93c5fd; background: #ffffff; color: #1d4ed8;
  font-size: 13px; font-weight: 700; line-height: 1; cursor: pointer;
}
.prm-split-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.prm-split-btn--remove { border-color: #fecaca; color: #dc2626; }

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
/* Header cells lock below the toolbar stack. Multi-row report headers get a
   per-row measured offset so title / group / column rows stack without gaps. */
.prm-grid thead th {
  position: sticky;
  top: var(--prm-th-top, var(--prm-sticky-th-top, var(--prm-filter-top)));
  z-index: 20;
  background-clip: padding-box;
}
.prm-grid--sqc thead th {
  box-shadow: inset 0 -1px 0 #cbd5e1;
}
.prm-grid-group { font-weight: 700; }
.prm-grid thead tr.prm-grid-group th:first-child { border-top-left-radius: 6px; }
.prm-grid thead tr.prm-grid-group th:last-child { border-top-right-radius: 6px; }
.prm-name-cell { text-align: left !important; padding-left: 7px !important; }
.prm-total-row td,
.prm-grid--sqc .prm-total-row td {
  font-weight: 700;
  background: #e2e8f0 !important;
  border-top: 2px solid #94a3b8 !important;
}
.prm-input-sheet .prm-total-row td { padding: 5px 6px !important; text-align: center; }
.prm-grid--sqc th { background: #D9E2F3; }
.prm-grid--sqc th.prm-pack-col-head { line-height: 1.12; padding-left: 3px; padding-right: 3px; white-space: normal; }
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
.prm-input-sheet select.prm-grid-progress-input { padding-left: 2px; padding-right: 2px; }
/* Compact shift dropdowns share the progress-input box and row height. */
/* Auto-calculated Bottles / Balance look read-only without disappearing. */
.prm-input-sheet .prm-grid-progress-input[readonly] {
  background: #f1f5f9; color: #334155; cursor: default;
}
/* Searchable Bottle Name combobox, rendered through a body portal so the
   table's horizontal scroll container never clips the options. */
.prm-bottle-combo-list {
  position: fixed; z-index: 9999; overflow-y: auto; padding: 3px;
  background: #ffffff; border: 1px solid #94a3b8; border-radius: 6px;
  box-shadow: 0 10px 25px rgba(15, 23, 42, 0.25);
  box-sizing: border-box; text-align: left;
}
.prm-bottle-combo-item {
  display: block; width: 100%; padding: 4px 7px;
  border: 0; border-radius: 4px; background: transparent;
  color: #0f172a; font: inherit; font-size: 12px; font-weight: 700;
  line-height: 1.25; text-align: left; white-space: normal; cursor: pointer;
}
.prm-bottle-combo-item:hover,
.prm-bottle-combo-item[data-active='true'] { background: #dbeafe; }
.prm-bottle-combo-empty {
  padding: 6px 8px; color: #64748b; font-size: 12px;
  font-weight: 600; text-align: left;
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
  z-index: 9999; width: 240px; padding: 8px; box-sizing: border-box;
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
/* Continuation date input on the local input sheets sits beside its ↳ marker. */
.prm-continuation-date { display: inline-flex; align-items: center; gap: 2px; width: 100%; min-width: 0; }
.prm-continuation-date.prm-continuation-date--readonly { justify-content: center; width: auto; }
.prm-continuation-date .prm-grid-progress-input { flex: 1 1 auto; min-width: 0; }
/* Rows carrying unsaved edits are tinted so the changed row stands out from
   its neighbours. Declared after the continuation rules so an edited child row
   is highlighted too, then reverts to its blue tint once saved. */
.prm-row-edited td,
.prm-row-edited td .prm-grid-progress-input:not([readonly]) { background: #fef3c7 !important; }
.prm-row-edited > td:first-child { box-shadow: inset 3px 0 0 #f59e0b; }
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
.prm-table-scroll { width: 100%; min-width: 0; }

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

/* ── Screen viewport containment & sticky unlock ─────────────────────────── */
@media screen {
  /* .app-body (overflow-hidden) and .app-main (overflow-y-auto without a fixed
     height) break position: sticky inside .prm-root when viewport scrolls. */
  .app-body:has(.prm-root),
  .app-main:has(.prm-root) {
    overflow: visible !important;
  }
  .prm-root {
    width: 100%;
    max-width: 100vw;
    overflow-x: clip;
  }
  .prm-sheet,
  .prm-report-left {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow-x: clip;
  }
  .prm-toolbar,
  .prm-filter-bar {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
  }
}

/* ── Responsive (screen): compact sticky stack + horizontal scroll ───────── */
@media screen and (max-width: 1024px) {
  .prm-root { padding: 12px 14px 28px; }
  .prm-toolbar {
    padding: 8px 10px;
    gap: 8px;
    margin-bottom: 10px;
    border-radius: 8px;
  }
  .prm-category-tabs,
  .prm-actions {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: thin;
    padding-bottom: 3px;
  }
  .prm-actions { margin-left: 0; }
  .prm-action-btn {
    height: 30px;
    padding: 0 10px;
    font-size: 11px;
    flex: 0 0 auto;
  }
  .prm-category-tab { flex: 0 0 auto; }
  .prm-filter-bar {
    padding: 6px 8px;
    gap: 6px;
  }

  .prm-sheet { padding: 14px 16px 18px; }
  .prm-table-scroll {
    display: block;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    overflow-x: auto !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    max-height: calc(100dvh - var(--prm-toolbar-top, 56px) - 96px);
    border: 1px solid #cbd5e1;
    border-radius: 6px;
  }
  .prm-table-scroll .prm-grid thead th {
    position: sticky;
    top: var(--prm-th-top, 0px);
    z-index: 20;
  }
  .prm-table-scroll > .prm-grid--sqc:not(.prm-input-sheet) {
    width: 1220px !important;
    min-width: 1220px !important;
    max-width: none !important;
  }
  .prm-table-scroll > .prm-input-sheet {
    width: max-content !important;
    max-width: none !important;
  }
  .prm-grid th,
  .prm-grid td {
    white-space: nowrap;
  }
  .prm-grid td.prm-name-cell,
  .prm-grid td.prm-reason-cell,
  .prm-grid td.prm-remarks-cell,
  .prm-grid td.prm-input-cell {
    white-space: normal;
    word-break: normal;
    overflow-wrap: break-word;
  }
  .prm-grid .prm-grid-progress-input,
  .prm-grid input[type="text"],
  .prm-grid input[type="number"],
  .prm-grid input[type="date"],
  .prm-grid select {
    min-height: 28px;
    min-width: 44px;
    font-size: 12px;
  }
  .prm-resorting-date-cell { overflow: visible; }
  .prm-pagination { gap: 8px; }
}

/* Tablet only: pin leading identity columns while swiping horizontally. */
@media screen and (min-width: 768px) and (max-width: 1024px) {
  .prm-grid--sqc th:nth-child(1),
  .prm-grid--sqc td:nth-child(1) {
    position: sticky;
    left: 0;
    z-index: 6;
    min-width: 46px;
    background: #ffffff;
  }
  .prm-grid--sqc th:nth-child(2),
  .prm-grid--sqc td:nth-child(2) {
    position: sticky;
    left: 46px;
    z-index: 6;
    min-width: 170px;
    background: #ffffff;
  }
  .prm-grid--sqc thead th:nth-child(1),
  .prm-grid--sqc thead th:nth-child(2) {
    z-index: 30;
    background: #D6E4FF;
  }
}

@media screen and (max-width: 767px) {
  .prm-root { padding: 8px 6px 24px; }
  .prm-filter-bar { position: static; box-shadow: none; }
  .prm-sheet { padding: 10px 8px 14px; }
  .prm-table-scroll { max-height: calc(100dvh - var(--prm-toolbar-top, 56px) - 96px); }
  .prm-pagination { padding: 0.5rem 0.25rem !important; }
  .prm-pagination > div { width: 100%; justify-content: space-between; flex-wrap: wrap; }
  /* Date picker is rendered inline (absolute); inside scroll containers it would clip.
     On small screens show it as a fixed centered popover. */
  .prm-resorting-date-cell { position: static !important; }
  .prm-date-popover {
    position: fixed !important;
    left: 50% !important;
    top: 50% !important;
    transform: translate(-50%, -50%) !important;
    width: min(320px, calc(100vw - 24px)) !important;
    max-width: calc(100vw - 24px) !important;
    z-index: 10050 !important;
  }
}

/* ── Print: portrait, zero browser header/footer margin, readable ───────── */
@page { size: A4 portrait; margin: 0; }
@media print {
  .prm-root { padding: 10mm !important; max-width: none !important; margin: 0 !important; }
  /* Never let sticky offsets leak into the printed / PDF sheet. */
  .prm-toolbar, .prm-filter-bar,
  .prm-grid thead, .prm-grid thead th {
    position: static !important;
    top: auto !important;
    box-shadow: none !important;
  }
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
  .prm-table-scroll { overflow: visible !important; max-height: none !important; width: 100% !important; display: block !important; }
  .prm-report-left > .prm-grid,
  .prm-table-scroll > .prm-grid { width: 100% !important; max-width: 100% !important; table-layout: fixed !important; }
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
  .prm-total-row td, .prm-grid--sqc .prm-total-row td { font-size: 10pt !important; font-weight: 700 !important; background: #e2e8f0 !important; }
  .prm-grid--sqc .prm-mc-spacer td { height: 6px !important; background: #ffffff !important; border-color: #cbd5e1 !important; }
  .prm-grid tr, .prm-input-sheet tr { break-inside: avoid; page-break-inside: avoid; }
  .prm-date-popover, .prm-date-clear, .prm-date-value svg { display: none !important; }
  .prm-root * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
}
`;

const ResortingStyles = React.memo(() => <style>{PRM_STYLES}</style>);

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

    const productionDate = normalizeIsoDate(entry.production_date) || asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    const lotNo = asText(entry.lot_no);
    const pcsPerPack = asNum(entry.pcs_per_pack);
    const packType = packTypeOf(entry);
    const reasonKey = normalizedReasonKey(entry);
    const cavKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey
    );
    const sourceKey = sqcBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey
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
        pcsPerPack,
        packType,
        packs: 0,
        looseBottles: 0,
        qty: 0,
        reason: dedupe(defectNamesOf(entry)),
        cav: dedupe([asText(entry.mould)]),
        sec: dedupe([asText(entry.section_no)]),
        remarks: asText(entry.remarks),
        isZero: false,
      };
      rows.push(group);
    }
    group.packs += asNum(entry.cartons);
    group.looseBottles += asNum(entry.defective_bottles);
    group.qty += entryQty(entry);
    group.reason = dedupe([...group.reason.split(', '), ...defectNamesOf(entry)]);
    group.cav = dedupe([...group.cav.split(', '), asText(entry.mould)]);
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

    const productionDate = normalizeIsoDate(entry.production_date) || asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    // Numbering entries have no lot column; keep the slot empty so it never
    // collides with a real SQC lot and still participates in the exact key.
    const lotNo = '';
    const pcsPerPack = asNum(entry.pcs_per_pack);
    const packType = packTypeOf(entry);
    const reasonKey = normalizedReasonKey(entry);
    const cavKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey
    );
    const sourceKey = numberingBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, reasonKey, cavKey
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
        pcsPerPack,
        packType,
        packs: 0,
        looseBottles: 0,
        qty: 0,
        reason: dedupe(defectNamesOf(entry)),
        cav: dedupe([asText(entry.mould)]),
        sec: dedupe([asText(entry.section_no)]),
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
    group.cav = dedupe([...group.cav.split(', '), asText(entry.mould)]);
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

/**
 * Equivalent merged identity for QC HOLD entries. Defects fill Reason while the
 * saved mould and section fill their own columns; checker, QA name and remarks
 * never split a row, and remarks are concatenated from the saved free text only.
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

    const productionDate = normalizeIsoDate(entry.production_date) || asText(entry.production_date);
    const jobName = bottleNameFor(entry, lookup);
    const shift = asNum(entry.shift) || 1;
    const lotNo = asText(entry.lot_no); // Genuine `0` stays visible as text.
    const pcsPerPack = asNum(entry.pcs_per_pack);
    const packType = packTypeOf(entry);
    const defectsKey = normalizedReasonKey(entry);
    const mouldKey = normalizedCavKey(entry);
    const key = mergedRowKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, defectsKey, mouldKey
    );
    const sourceKey = qcBatchSourceKey(
      productionDate, machineNo, jobName, shift, lotNo, pcsPerPack, packType, defectsKey, mouldKey
    );

    const mould = dedupe([asText(entry.mould)]);
    const section = dedupe([asText(entry.section_no)]);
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
        pcsPerPack,
        packType,
        packs: 0,
        qty: 0,
        looseBottles: 0,
        mould,
        section,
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
    group.mould = dedupe([...group.mould.split(', '), asText(entry.mould)]);
    group.section = dedupe([...group.section.split(', '), asText(entry.section_no)]);
    if (remark) group.remarks = dedupe([...group.remarks.split(', '), remark]);
  }
  return rows.filter((row) => row.qty > 0 || row.packs > 0 || row.looseBottles > 0 || !!row.defects);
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
  cartons: number;
  bottles: number;
  qty: number;
  ok: number;
  rejected: number;
  balance: number;
  balanceQty: number;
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

/** Two-line pack labels shared by the report and input-sheet headers. */
const STACKED_PACK_HEADERS: Record<string, [string, string]> = {
  'Pack Size': ['Pack', 'Size'],
  'Pack Type': ['Pack', 'Type'],
  'Repack Size': ['Repack', 'Size'],
  'Repack Type': ['Repack', 'Type'],
  'Balance Qty': ['Balance', 'Qty'],
};

const renderColumnHeader = (label: string): React.ReactNode => {
  const parts = STACKED_PACK_HEADERS[label];
  if (!parts) return label;
  return (
    <>
      {parts[0]}
      <br />
      {parts[1]}
    </>
  );
};

interface DetailTableRowProps {
  row: DisplayDetailRow;
  matrixLabel: string;
  showLot: boolean;
  canEdit: boolean;
  viewOnly: boolean;
  isEdited: boolean;
  okQty: number;
  rejected: number;
  balance: number;
  pickedDate: string;
  effectiveDate: string;
  dateOpen: boolean;
  dateDraft: DateDraft | null;
  defectCategoryByName: Map<string, string>;
  onProgressChange: (row: DisplayDetailRow, field: 'okQty' | 'rejected', value: string) => void;
  onToggleDatePicker: (uiId: string, seedIso: string) => void;
  onClearResortingDate: (uiId: string) => void;
  onDateDraftChange: (draft: DateDraft) => void;
  onPickResortingDate: (day: number) => void;
  onCommitResortingDate: () => void;
  onCloseDatePicker: () => void;
}

const DetailTableRow = React.memo<DetailTableRowProps>(({
  row,
  matrixLabel,
  showLot,
  canEdit,
  viewOnly,
  isEdited,
  okQty,
  rejected,
  balance,
  pickedDate,
  effectiveDate,
  dateOpen,
  dateDraft,
  defectCategoryByName,
  onProgressChange,
  onToggleDatePicker,
  onClearResortingDate,
  onDateDraftChange,
  onPickResortingDate,
  onCommitResortingDate,
  onCloseDatePicker,
}) => {
  const active = row.packs > 0;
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
    <tr
      className={[
        row.isChild ? 'prm-continuation-row' : '',
        isEdited ? 'prm-row-edited' : '',
      ].filter(Boolean).join(' ') || undefined}
    >
      <td className="text-center whitespace-nowrap">
        {row.isChild ? '' : row.machineNo}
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
      <td>{row.isChild ? '' : row.packType || '—'}</td>
      <td>{!row.isChild && row.pcsPerPack > 0 ? row.pcsPerPack : ''}</td>
      <td>{!row.isChild && row.packs > 0 ? row.packs : ''}</td>
      <td>{!row.isChild && row.pcsPerPack > 0 && row.packs > 0 ? row.pcsPerPack * row.packs : ''}</td>
      <td className="prm-reason-cell">
        {!row.isChild && <DefectTags value={row.reason} categoryByName={defectCategoryByName} />}
      </td>
      <td>{row.isChild ? '' : row.cav}</td>
      <td>{row.isChild ? '' : row.section}</td>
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
          viewOnly ? (
            <span>{okQty}</span>
          ) : (
            <input
              type="number" min={0} max={row.packs} step={1}
              className="prm-grid-progress-input" readOnly={!canEdit}
              value={okQty}
              aria-label={`${matrixLabel} OK Packs for ${row.bottleName} on ${row.productionDate}`}
              onChange={(e) => onProgressChange(row, 'okQty', e.target.value)}
            />
          )
        ) : ''}
      </td>
      <td className="prm-progress-cell">
        {active ? (
          viewOnly ? (
            <span>{rejected}</span>
          ) : (
            <input
              type="number" min={0} max={row.packs} step={1}
              className="prm-grid-progress-input" readOnly={!canEdit}
              value={rejected}
              aria-label={`${matrixLabel} Rejected Packs for ${row.bottleName} on ${row.productionDate}`}
              onChange={(e) => onProgressChange(row, 'rejected', e.target.value)}
            />
          )
        ) : ''}
      </td>
      <td>{active ? balance : ''}</td>
      <td>{active && row.pcsPerPack > 0 ? balance * row.pcsPerPack : ''}</td>
      <td className="prm-remarks-cell prm-name-cell">{row.notes}</td>
    </tr>
  );
}, (prev, next) => (
  (prev.row === next.row || (
    prev.row.uiId === next.row.uiId
    && prev.row.packs === next.row.packs
    && prev.row.qty === next.row.qty
    && prev.row.notes === next.row.notes
  ))
  && prev.matrixLabel === next.matrixLabel
  && prev.showLot === next.showLot
  && prev.canEdit === next.canEdit
  && prev.viewOnly === next.viewOnly
  && prev.isEdited === next.isEdited
  && prev.okQty === next.okQty
  && prev.rejected === next.rejected
  && prev.balance === next.balance
  && prev.pickedDate === next.pickedDate
  && prev.effectiveDate === next.effectiveDate
  && prev.dateOpen === next.dateOpen
  && prev.dateDraft === next.dateDraft
  && prev.defectCategoryByName === next.defectCategoryByName
  && prev.onProgressChange === next.onProgressChange
  && prev.onToggleDatePicker === next.onToggleDatePicker
  && prev.onClearResortingDate === next.onClearResortingDate
  && prev.onDateDraftChange === next.onDateDraftChange
  && prev.onPickResortingDate === next.onPickResortingDate
  && prev.onCommitResortingDate === next.onCommitResortingDate
  && prev.onCloseDatePicker === next.onCloseDatePicker
));

/** Shared detail sheet for SQC, QC HOLD and NUMBERING selections. */
const DetailTable: React.FC<{
  kind: ResortingKind;
  matrixLabel: string;
  rows: DisplayDetailRow[];
  allMachines: MachineNo[];
  defectCategoryByName: Map<string, string>;
  canEdit: boolean;
  /** All Data renders every progress cell as plain text, never an input. */
  viewOnly?: boolean;
  /** UI ids whose unsaved date/progress should be tinted in this table. */
  editedUiIds?: Set<string>;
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
  /** Group by MC No with spacer rows (Pending/Completed); false renders flat date order (All Data). */
  groupByMachine?: boolean;
  note?: string;
  /** Pending SQC/QC/Numbering rows default to yesterday when no resorting date is picked. */
  pendingDateDefault?: boolean;
  /** Pending-only footer totals; omitted on Completed and All Data views. */
  totals?: KindTotals;
}> = React.memo(({
  kind, matrixLabel, rows, allMachines,
  defectCategoryByName, canEdit, viewOnly = false, editedUiIds, progressFor, onProgressChange,
  resortingDateFor, datePickerOpenFor, onToggleDatePicker,
  onClearResortingDate, dateDraft, onDateDraftChange,
  onPickResortingDate, onCommitResortingDate, onCloseDatePicker,
  emptyMessage, groupByMachine = true, note, pendingDateDefault = false, totals,
}) => {
  const columns = kind === 'numbering' ? NUMBERING_TABLE_COLUMNS : DETAIL_TABLE_COLUMNS;
  const columnCount = columns.length;
  const showLot = kind !== 'numbering';
  const nowrapHeaders = useMemo(() => new Set([
    'MC No', 'Date', 'Shift', 'Lot',
    'Cartons', 'Bottles', 'Mould', 'Section', 'Resorting Date', 'OK Qty', 'Rejected', 'Balance',
  ]), []);
  // Newest production dates first inside each machine block. The sort is stable,
  // so a linked continuation row stays under its parent when dates match.
  const machineBlocks = useMemo(() => (
    groupByMachine
      ? allMachines
          .map((machineNo) => ({
            machineNo,
            rows: rows
              .filter((row) => row.machineNo === machineNo)
              .sort(compareDetailDisplayOrder),
          }))
          .filter((block) => block.rows.length > 0)
      : []
  ), [allMachines, groupByMachine, rows]);

  const todayIso = todayIsoDate();
  const yesterdayIso = shiftIsoByDays(todayIso, -1);

  const renderDetailRow = (row: DisplayDetailRow) => {
    const active = row.packs > 0;
    const progress = active
      ? progressFor(row, row.packs)
      : { okQty: 0, rejected: 0, balance: 0 };
    const pickedDate = resortingDateFor(row.uiId);
    const effectiveDate = pickedDate
      || (row.isChild
        ? todayIso
        : pendingDateDefault
          ? yesterdayIso
          : row.productionDate);
    const dateOpen = datePickerOpenFor(row.uiId);
    return (
      <DetailTableRow
        key={row.uiId}
        row={row}
        matrixLabel={matrixLabel}
        showLot={showLot}
        canEdit={canEdit}
        viewOnly={viewOnly}
        isEdited={Boolean(editedUiIds?.has(row.uiId))}
        okQty={progress.okQty}
        rejected={progress.rejected}
        balance={progress.balance}
        pickedDate={pickedDate}
        effectiveDate={effectiveDate}
        dateOpen={dateOpen}
        dateDraft={dateOpen ? dateDraft : null}
        defectCategoryByName={defectCategoryByName}
        onProgressChange={onProgressChange}
        onToggleDatePicker={onToggleDatePicker}
        onClearResortingDate={onClearResortingDate}
        onDateDraftChange={onDateDraftChange}
        onPickResortingDate={onPickResortingDate}
        onCommitResortingDate={onCommitResortingDate}
        onCloseDatePicker={onCloseDatePicker}
      />
    );
  };

  return (
  <div className="prm-table-scroll">
  <table className="prm-grid prm-grid--sqc table-fixed w-full text-xs">
    <colgroup>
      {columns.map((column, i) => (
        <col key={`${kind}-detail-col-${i}`} style={{ width: column.width }} />
      ))}
    </colgroup>
    <thead>
      <tr className="prm-grid-group">
        {columns.map((column, columnIndex) => (
          <th
            key={`${kind}-detail-head-${columnIndex}`}
            className={`bg-[#D6E4FF] text-black font-bold border-black${
              nowrapHeaders.has(column.label) ? ' whitespace-nowrap' : ''
            }${STACKED_PACK_HEADERS[column.label] ? ' prm-pack-col-head' : ''}`}
          >
            {renderColumnHeader(column.label)}
          </th>
        ))}
      </tr>
    </thead>
    <tbody>
      {rows.length === 0 ? (
        <tr><td colSpan={columnCount}>{emptyMessage}</td></tr>
      ) : groupByMachine ? (
        machineBlocks.map((block, blockIndex) => (
          <React.Fragment key={`${kind}-mc-${block.machineNo}`}>
            {block.rows.map(renderDetailRow)}
            {blockIndex < machineBlocks.length - 1 && (
              <tr className="prm-mc-spacer" key={`${kind}-mc-${block.machineNo}-spacer`}>
                <td colSpan={columnCount}>&nbsp;</td>
              </tr>
            )}
          </React.Fragment>
        ))
      ) : (
        rows.map(renderDetailRow)
      )}
      {note && (
        <tr className="prm-note-row border border-t-0 border-black">
          <td colSpan={columnCount} className="border border-t-0 border-black px-3 py-2 font-bold text-black">
            {note}
          </td>
        </tr>
      )}
    </tbody>
    {totals && rows.length > 0 && (
      <tfoot>
        <tr className="prm-total-row">
          <td className="text-center">Total</td>
          <td />
          <td />
          <td />
          {showLot && <td />}
          <td />
          <td />
          <td>{totals.cartons}</td>
          <td>{totals.bottles}</td>
          <td />
          <td />
          <td />
          <td />
          <td>{totals.ok}</td>
          <td>{totals.rejected}</td>
          <td>{totals.balance}</td>
          <td>{totals.balanceQty}</td>
          <td />
        </tr>
      </tfoot>
    )}
  </table>
  </div>
  );
});

const InputSheetTotalFooter: React.FC<{
  columns: DetailColumn[];
  values: Partial<Record<string, string | number>>;
  showDeleteColumn?: boolean;
}> = ({ columns, values, showDeleteColumn = false }) => (
  <tfoot>
    <tr className="prm-total-row">
      {columns.map((column, index) => {
        if (column.checkbox) {
          return <td key={`total-col-${index}`} className="prm-input-cell prm-input-check-cell" />;
        }
        if (column.label === 'Date') {
          return <td key={`total-col-${index}`} className="prm-input-cell font-bold">Total</td>;
        }
        const val = column.label ? values[column.label] : undefined;
        return (
          <td key={`total-col-${index}`} className="prm-input-cell">
            {val !== undefined && val !== '' ? val : ''}
          </td>
        );
      })}
      {showDeleteColumn && <td className="prm-input-cell print:hidden" />}
    </tr>
  </tfoot>
);

/**
 * Shared column layout for the PDI / Packing Conversion / Repacking / RFC input sheets. The final
 * column is left unsized so it absorbs spare width; every other column keeps
 * its exact pixel width from the table's column model.
 */
const InputTableLayout: React.FC<{ prefix: string; columns: DetailColumn[]; showDeleteColumn?: boolean }> = ({
  prefix,
  columns,
  showDeleteColumn = false,
}) => (
  <>
    <colgroup>
      {columns.map((column, index) => (
        <col
          key={`${prefix}-col-${index}`}
          style={
            column.label === 'Remarks' || column.label === 'Remark'
              ? undefined
              : { width: column.width }
          }
        />
      ))}
      {showDeleteColumn && (
        <col key={`${prefix}-col-delete`} style={{ width: '36px' }} />
      )}
    </colgroup>
    <thead>
      <tr className="prm-grid-group">
        {columns.map((column, index) => (
          <th
            key={`${prefix}-head-${index}`}
            className={STACKED_PACK_HEADERS[column.label] ? 'prm-pack-col-head' : undefined}
          >
            {renderColumnHeader(column.label)}
          </th>
        ))}
        {showDeleteColumn && <th key={`${prefix}-head-delete`} className="print:hidden" />}
      </tr>
    </thead>
  </>
);

/** Small delete control used only by the pending input sheets. */
const InputRowDeleteButton: React.FC<{ onClick: () => void; disabled?: boolean }> = ({
  onClick,
  disabled = false,
}) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label="Delete row"
    title="Delete row"
    className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
  >
    <Trash2 size={14} />
  </button>
);

/** Compact checkbox dropdown used by the All Data header filters. */
const MultiSelectFilter: React.FC<{
  label: string;
  options: string[];
  value: string[];
  onChange: (next: string[]) => void;
  widthClass?: string;
}> = ({ label, options, value, onChange, widthClass = 'min-w-20' }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const updateMenuPosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = 208;
    setCoords({
      top: rect.bottom + 4,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8)),
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const handleScroll = (event: Event) => {
      if (menuRef.current && menuRef.current.contains(event.target as Node)) return;
      updateMenuPosition();
    };
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current && rootRef.current.contains(target)) return;
      if (menuRef.current && menuRef.current.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', updateMenuPosition);
    window.addEventListener('scroll', handleScroll, true);
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('resize', updateMenuPosition);
      window.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, updateMenuPosition]);

  const toggleOption = (option: string) => {
    onChange(value.includes(option) ? value.filter((item) => item !== option) : [...value, option]);
  };
  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Filter by ${label}`}
        className={`${ALL_DATA_CONTROL_CLASS} inline-flex ${widthClass} items-center justify-between gap-1 transition-colors cursor-pointer ${
          value.length > 0
            ? 'border-blue-600! bg-blue-50! text-blue-700!'
            : 'hover:bg-slate-50'
        }`}
      >
        <span className="truncate">
          {value.length === 0 ? label : `${label} (${value.length})`}
        </span>
        <span className="text-slate-400" aria-hidden="true">▾</span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-multiselectable="true"
            style={{ position: 'fixed', top: `${coords.top}px`, left: `${coords.left}px`, zIndex: 9999 }}
            className="max-h-56 w-52 overflow-auto rounded-md border border-slate-200 bg-white p-1 shadow-lg"
          >
            {options.length === 0 ? (
              <p className="px-2 py-1 text-[11px] text-slate-400">No values</p>
            ) : options.map((option) => {
              const selected = value.includes(option);
              return (
                <label
                  key={option}
                  className="flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => toggleOption(option)}
                    className="h-3 w-3"
                  />
                  <span className="truncate" title={option}>{option}</span>
                </label>
              );
            })}
            <div className="mt-1 flex items-center justify-between border-t border-slate-100 px-1.5 pt-1">
              <button
                type="button"
                onClick={() => onChange([])}
                className="rounded px-1 py-0.5 text-[10px] font-semibold text-slate-500 hover:bg-slate-100"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded px-1 py-0.5 text-[10px] font-semibold text-blue-700 hover:bg-blue-50"
              >
                Done
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

/** Plain-text cell for an All Data input-sheet row (never editable). */
const allDataInputCell = (kind: InputSheetKind, label: string, row: Record<string, unknown>): React.ReactNode => {
  const text = (value: unknown) => (value === undefined || value === null ? '' : String(value));
  const date = (value: unknown) => {
    const iso = text(value);
    return iso ? formatEntryDate(iso) : '';
  };
  switch (label) {
    case '': return '';
    case 'Date': return date(row.date);
    case 'Batch ID': return text(row.batchId);
    case 'Bottle Name': return text(row.bottleName);
    case 'Pack Size': return text(row.packSize);
    case 'Pack Type': return text(row.packType);
    case 'Cartons': return text(row.cartons);
    case 'Bottles': return text(row.bottles);
    case 'Defects': return text(row.defect);
    case 'Resorting Date': return date(row.resortingDate);
    case 'OK Qty (Cartons)':
    case 'OK Qty (Bottles)': return text(row.okQty);
    case 'Rejected (Cartons)':
    case 'Rejected (Bottles)': return text(row.rejected);
    case 'Balance (Cartons)':
    case 'Balance (Bottles)': return text(row.balance);
    case 'Balance Qty':
      return kind === 'packingConversion'
        ? text(row.balance)
        : autoCartonBalanceQty(text(row.packSize), text(row.balance));
    case 'Remarks': return text(row.remarks);
    case 'Remark': return text(row.remark);
    case 'Repack Size': return text(row.repackSize);
    case 'Repack Type': return text(row.repackType);
    case 'Repack Cartons': return text(row.repackCartons);
    default: return text((row as Record<string, unknown>)[label]);
  }
};

const allDataContinuationCell = (label: string, child: InputContinuationRow, packSize = 0): React.ReactNode => {
  switch (label) {
    case 'Resorting Date':
      return (
        <span className="prm-continuation-date prm-continuation-date--readonly">
          <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
          <span>{child.date ? formatEntryDate(child.date) : ''}</span>
        </span>
      );
    case 'OK Qty (Cartons)':
      return child.okQty > 0 ? String(child.okQty) : '';
    case 'Rejected (Cartons)':
      return child.rejected > 0 ? String(child.rejected) : '';
    case 'Balance (Cartons)':
      return String(child.balance);
    case 'Balance Qty':
      return packSize > 0 ? String(child.balance * packSize) : '';
    case 'Remarks':
      return child.remarks || '';
    default:
      return '';
  }
};

/** Display values for one Packing Conversion continuation leg in a read-only sheet. */
interface AllDataPackingLegView {
  date: string;
  repackSize: string;
  repackType: string;
  repackCartons: number;
  okBottles: number;
  rejectedBottles: number;
  balanceBottles: number;
  remark: string;
}

const allDataPackingLegCell = (label: string, leg: AllDataPackingLegView): React.ReactNode => {
  switch (label) {
    case 'Date':
      return (
        <span className="prm-continuation-date prm-continuation-date--readonly">
          <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
          <span>{leg.date ? formatEntryDate(leg.date) : ''}</span>
        </span>
      );
    case 'Repack Size': return leg.repackSize;
    case 'Repack Type': return leg.repackType;
    case 'Repack Cartons': return leg.repackCartons > 0 ? String(leg.repackCartons) : '';
    case 'OK Qty (Bottles)': return leg.okBottles > 0 ? String(leg.okBottles) : '';
    case 'Rejected (Bottles)': return leg.rejectedBottles > 0 ? String(leg.rejectedBottles) : '';
    case 'Balance (Bottles)': return String(leg.balanceBottles);
    case 'Balance Qty': return String(leg.balanceBottles);
    case 'Remark': return leg.remark;
    default: return '';
  }
};

const allDataPackingLegRow = (
  key: string,
  leg: AllDataPackingLegView,
  columns: DetailColumn[]
): React.ReactNode => (
  <tr key={key} className="prm-continuation-row">
    {columns.map((column, index) => (
      <td key={`${key}-${index}`} className="prm-input-cell">
        {allDataPackingLegCell(column.label, leg)}
      </td>
    ))}
  </tr>
);

/** Read-only table for PDI / Packing Conversion / Repacking / RFC in All Data and Completed. */
const AllDataReadOnlySheet: React.FC<{
  kind: InputSheetKind;
  title: string;
  columns: DetailColumn[];
  rows: ReadonlyArray<unknown>;
  emptyMessage: string;
  getContinuationRows?: (row: unknown) => InputContinuationRow[];
  renderExtraRows?: (row: unknown) => React.ReactNode;
}> = React.memo(({ kind, title, columns, rows, emptyMessage, getContinuationRows, renderExtraRows }) => {
  // The editable sheets reserve column 0 for the checkbox; read-only views omit it.
  const displayColumns = columns[0]?.checkbox ? columns.slice(1) : columns;
  return (
    <div className="prm-report-left w-full min-w-0 overflow-visible">
      <div className="mb-2 flex items-center justify-between">
        <div className="text-sm font-bold text-slate-800">{title}</div>
      </div>
      <div className="prm-table-scroll">
      <table
        className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
        style={{ minWidth: inputSheetMinWidth(displayColumns) }}
      >
        <InputTableLayout prefix={`all-${kind}`} columns={displayColumns} />
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={displayColumns.length} className="prm-input-cell">{emptyMessage}</td></tr>
          ) : rows.map((rawRow) => {
            const row = rawRow as Record<string, unknown>;
            const childRows = getContinuationRows ? getContinuationRows(rawRow) : [];
            return (
              <React.Fragment key={String(row.id)}>
                <tr>
                  {displayColumns.map((column, index) => (
                    <td key={`${kind}-all-${index}`} className="prm-input-cell">
                      {allDataInputCell(kind, column.label, row)}
                    </td>
                  ))}
                </tr>
                {childRows.map((child) => (
                  <tr key={child.key} className="prm-continuation-row">
                    {displayColumns.map((column, index) => (
                      <td key={`${child.key}-all-${index}`} className="prm-input-cell">
                        {allDataContinuationCell(column.label, child, asNum(row.packSize))}
                      </td>
                    ))}
                  </tr>
                ))}
                {renderExtraRows ? renderExtraRows(rawRow) : null}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      </div>
    </div>
  );
});

/**
 * Searchable Bottle Name picker for the PDI / Packing Conversion / Repacking /
 * RFC sheets. Typing filters the Bottle Master names in real time; picking an
 * option commits the exact name so the row can auto-fill Pack Size / Pack Type.
 * The option list uses a body portal, matching the module's other popovers, so
 * the table's horizontal scroll container cannot clip it.
 */
const BottleNameCombobox: React.FC<{
  value: string;
  options: string[];
  disabled?: boolean;
  placeholder?: string;
  ariaLabel: string;
  className?: string;
  onChange: (value: string) => void;
  onSelect: (value: string) => void;
}> = ({ value, options, disabled = false, placeholder, ariaLabel, className, onChange, onSelect }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({ left: 0, width: 220, maxHeight: 240 });

  const filtered = useMemo(() => {
    const query = value.trim().toLowerCase();
    // Re-focusing a cell that already holds an exact bottle name should reopen
    // the full list, not a single-item list filtered by that name.
    const isExactSelection = options.some((option) => option.toLowerCase() === query);
    const matches = query && !isExactSelection
      ? options.filter((option) => option.toLowerCase().includes(query))
      : options;
    return matches.slice(0, 100);
  }, [options, value]);

  const updatePosition = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    const rect = input.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setOpen(false);
      return;
    }
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const flip = spaceBelow < 260 && spaceAbove > spaceBelow;
    const width = Math.min(rect.width, window.innerWidth - 16);
    setCoords({
      top: flip ? undefined : rect.bottom + 4,
      bottom: flip ? window.innerHeight - rect.top + 4 : undefined,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      width,
      maxHeight: Math.min(260, Math.max(140, (flip ? spaceAbove : spaceBelow) - 12)),
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const handleScroll = (event: Event) => {
      if (listRef.current && listRef.current.contains(event.target as Node)) return;
      updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (inputRef.current?.contains(target)) return;
      if (listRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [open]);

  const choose = (name: string) => {
    onSelect(name);
    setOpen(false);
    setActiveIndex(0);
    inputRef.current?.blur();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActiveIndex((index) => Math.min(filtered.length - 1, index + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === 'Enter' && open && filtered[activeIndex]) {
      event.preventDefault();
      choose(filtered[activeIndex]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        className={className ?? 'prm-grid-progress-input'}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          onChange(event.target.value);
          setActiveIndex(0);
          setOpen(true);
        }}
        onFocus={() => {
          if (!disabled) setOpen(true);
        }}
        onKeyDown={handleKeyDown}
      />
      {open && !disabled && createPortal(
        <div
          ref={listRef}
          className="prm-bottle-combo-list"
          style={{
            top: coords.top,
            bottom: coords.bottom,
            left: coords.left,
            width: coords.width,
            maxHeight: coords.maxHeight,
          }}
          role="listbox"
          aria-label={`${ariaLabel} options`}
        >
          {filtered.length === 0 ? (
            <div className="prm-bottle-combo-empty">No bottles found</div>
          ) : filtered.map((name, index) => (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={name === value}
              className="prm-bottle-combo-item"
              data-active={index === activeIndex ? 'true' : undefined}
              title={name}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(name)}
            >
              {name}
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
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
  /** Completed tables show 50 parent records per page. */
  const [completedPage, setCompletedPage] = useState(1);
  /** Global toolbar search for the Pending and Completed tables. */
  const [searchQuery, setSearchQuery] = useState('');
  /** All Data header filters (dates, MC No, Bottle Name, Shift, Defects, Mould, Section). */
  const [allDataFilters, setAllDataFilters] = useState<AllDataHeaderFilters>(defaultAllDataFilters);
  const allDataFilterKey = JSON.stringify(allDataFilters);
  /** Completed mode always starts with yesterday + today; Pending ignores dates. */
  const handleStatusFilterChange = (value: StatusFilter) => {
    setStatusFilter(value);
    if (value === 'completed') {
      setFromDate(isoDateDaysAgo(1));
      setToDate(todayIsoDate());
    } else {
      setFromDate('');
      setToDate('');
      if (value === 'all' && statusFilter !== 'all') {
        setAllDataFilters(defaultAllDataFilters());
      }
    }
  };

  // Input-tab UI state is initialized after data state declarations below.
  /** All saved SQC / QC HOLD / NUMBERING entries across every production date. */
  const [entries, setEntries] = useState<RepackingSqcQcHoldEntry[]>([]);
  const [numberingEntries, setNumberingEntries] = useState<RepackingNumberingEntry[]>([]);
  const [bottleNames, setBottleNames] = useState<BottleNameItem[]>([]);
  /** Pack types from hpr.packaging_master, the same source Master Management uses. */
  const [packingMasterPackTypes, setPackingMasterPackTypes] = useState<string[]>([]);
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
  /** Selected production date (YYYY-MM-DD) for the Report tab. */
  const [reportDate, setReportDate] = useState<string>(() => todayIsoDate());
  /** Selected production month (YYYY-MM) for the Disposal of Non Conformity report. */
  const [reportMonth, setReportMonth] = useState<string>(() => todayIsoDate().slice(0, 7));
  /** Sub-tab inside the Report tab: SQC / QC Hold (QA-F-10), Numbering, or Disposal. */
  const [reportSubTab, setReportSubTab] = useState<ReportSubTab>('sqc_qc');
  /** Module root: measures the outer app header and sticky toolbar/filter stack. */
  const rootRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const toolbar = root.querySelector<HTMLElement>('.prm-toolbar');
    if (!toolbar) return;

    const findVerticalScroller = (el: HTMLElement): HTMLElement | null => {
      let cur = el.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const oy = window.getComputedStyle(cur).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight + 1) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    let rafId = 0;
    let lastToolbarTop = -1;
    let lastFilterTop = -1;
    let lastStickyThTop = -1;

    const measure = () => {
      rafId = 0;
      const scroller = findVerticalScroller(root);
      const appHeader = document.querySelector<HTMLElement>('.app-header, header');
      let toolbarTop = 0;
      if (appHeader) {
        const headerRect = appHeader.getBoundingClientRect();
        const headerPos = window.getComputedStyle(appHeader).position;
        if (!scroller) {
          if (headerPos === 'sticky' || headerPos === 'fixed') {
            toolbarTop = Math.max(0, Math.round(headerRect.height));
          }
        } else {
          const scrollerRect = scroller.getBoundingClientRect();
          if ((headerPos === 'sticky' || headerPos === 'fixed') && scroller.contains(appHeader)) {
            toolbarTop = Math.max(0, Math.round(headerRect.height));
          } else if (headerRect.bottom > scrollerRect.top) {
            toolbarTop = Math.max(0, Math.round(headerRect.bottom - scrollerRect.top));
          }
        }
      }

      const toolbarHeight = Math.floor(toolbar.getBoundingClientRect().height);
      const secondary = root.querySelector<HTMLElement>('.prm-filter-bar, .prm-qaf10-bar');
      const secondaryHeight = secondary ? Math.floor(secondary.getBoundingClientRect().height) : 0;
      const filterTop = toolbarTop + toolbarHeight;
      const useContainerSticky = typeof window !== 'undefined' && window.innerWidth <= 1024;
      const stickyThTop = useContainerSticky ? 0 : filterTop + secondaryHeight;

      if (toolbarTop !== lastToolbarTop) {
        lastToolbarTop = toolbarTop;
        root.style.setProperty('--prm-toolbar-top', `${toolbarTop}px`);
      }
      if (filterTop !== lastFilterTop) {
        lastFilterTop = filterTop;
        root.style.setProperty('--prm-filter-top', `${filterTop}px`);
      }
      if (stickyThTop !== lastStickyThTop) {
        lastStickyThTop = stickyThTop;
        root.style.setProperty('--prm-sticky-th-top', `${stickyThTop}px`);
      }

      root
        .querySelectorAll<HTMLElement>('.prm-grid thead, .prm-num-grid thead, .prm-qaf10-grid thead')
        .forEach((thead) => {
          let offset = stickyThTop;
          thead.querySelectorAll<HTMLElement>('tr').forEach((row) => {
            const nextTop = `${Math.floor(offset)}px`;
            if (row.style.getPropertyValue('--prm-th-top') !== nextTop) {
              row.style.setProperty('--prm-th-top', nextTop);
            }
            offset += row.getBoundingClientRect().height;
          });
        });
    };

    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();
    const appHeader = document.querySelector<HTMLElement>('.app-header, header');
    const secondary = root.querySelector<HTMLElement>('.prm-filter-bar, .prm-qaf10-bar');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasure);
    if (observer) {
      if (appHeader) observer.observe(appHeader);
      observer.observe(toolbar);
      if (secondary) observer.observe(secondary);
    }
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('orientationchange', scheduleMeasure);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('orientationchange', scheduleMeasure);
    };
  }, [selectedLog.kind, reportSubTab, statusFilter, loading, completedPage, allDataLoaded]);
  // Any filter, search or tab change returns the Completed/All Data table to page 1.
  useEffect(() => {
    setCompletedPage(1);
  }, [fromDate, allDataFilterKey, searchQuery, selectedLog.kind, statusFilter, toDate]);
  // Switching module tabs resets the All Data header filters and restores the 2-month date range.
  useEffect(() => {
    setAllDataFilters(defaultAllDataFilters());
  }, [selectedLog.kind]);
  /** Defect master is still used to colour the inline Reason badges. */
  const [defectGroups, setDefectGroups] = useState<DefectGroup[]>([]);
  const [defectIdByName, setDefectIdByName] = useState<Map<string, number>>(() => new Map());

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
        if (!active) return;
        setDefectGroups(groupDefectsByType(defects));
        const idMap = new Map<string, number>();
        for (const d of defects) {
          const name = asText(d.defect_name).toLowerCase();
          const id = Number(d.defect_id);
          if (name && Number.isFinite(id) && id > 0 && !idMap.has(name)) {
            idMap.set(name, id);
          }
        }
        setDefectIdByName(idMap);
      })
      .catch(() => {
        if (!active) return;
        setDefectGroups([]);
        setDefectIdByName(new Map());
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  // Pack Type options come from the Packaging Master (packaging_code), the same
  // source the Master Management panel and Quality Module read.
  useEffect(() => {
    let active = true;
    planningRepository
      .getPackagingMasters()
      .then((result) => {
        if (!active || !result.ok) return;
        const codes = [...new Set(result.rows.map((row) => asText(row.packaging_code)).filter(Boolean))]
          .sort((a, b) => a.localeCompare(b));
        setPackingMasterPackTypes(codes);
      })
      .catch((err) => console.error('Failed to load packaging master pack types:', err));
    return () => {
      active = false;
    };
  }, [refreshKey]);

  // Core load: SQC / QC HOLD / Numbering + saved resorting logs load immediately.
  // Secondary input tabs (PDI, Packing Conversion, Repacking, Returned Stock)
  // are fetched lazily on first visit to avoid blocking initial mount.
  const hydratedRowBottleIdsRef = useRef<Map<string, number>>(new Map());
  const [secondaryLoading, setSecondaryLoading] = useState(false);
  const [secondaryLoadError, setSecondaryLoadError] = useState('');
  const loadedSecondaryTabsRef = useRef<Set<InputSheetKind>>(new Set());
  const inFlightSecondaryTabsRef = useRef<Set<InputSheetKind>>(new Set());
  const secondaryErrorsRef = useRef<Partial<Record<InputSheetKind, string>>>({});
  const dirtyInputKindsRef = useRef<Set<InputSheetKind>>(new Set());
  const coreFetchSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const syncOriginIdRef = useRef(`resorting-${Math.random().toString(36).slice(2)}`);
  const dirtyResortingKindsRef = useRef<Set<ResortingKind>>(new Set());
  const savingRef = useRef(false);
  savingRef.current = saving;
  const pendingSelectiveHydrationRef = useRef<{ preserveKinds: Set<ResortingKind> } | null>(null);
  const bottleContextRef = useRef<{ bottles: typeof bottles; bottleNames: BottleNameItem[] }>({
    bottles,
    bottleNames,
  });
  bottleContextRef.current = { bottles, bottleNames };

  useEffect(() => {
    let active = true;
    const seq = (coreFetchSeqRef.current += 1);
    pendingSelectiveHydrationRef.current = null;
    loadedSecondaryTabsRef.current.clear();
    inFlightSecondaryTabsRef.current.clear();
    secondaryErrorsRef.current = {};
    setSecondaryLoadError('');
    setLoading(true);
    setLoadError('');
    setAllDataLoaded(false);

    Promise.allSettled([
      repackingRepository.getAllRepackingData(),
      repackingRepository.getResortingLogs(),
    ]).then(([repackingRes, logsRes]) => {
      if (!active || seq !== coreFetchSeqRef.current) return;
      const loadErrors: string[] = [];

      if (repackingRes.status === 'fulfilled') {
        const sqcList = asArray<RepackingSqcQcHoldEntry>(repackingRes.value?.sqc);
        const numberingList = asArray<RepackingNumberingEntry>(repackingRes.value?.numbering);
        const nextBottles = asArray<BottleNameItem>(repackingRes.value?.bottleNames);
        setEntries(sqcList);
        setNumberingEntries(numberingList);
        setBottleNames(nextBottles);
      } else {
        console.error('Failed to load SQC / QC HOLD / Numbering data:', repackingRes.reason);
        setEntries([]);
        setNumberingEntries([]);
        loadErrors.push(`SQC / QC / Numbering: ${errorMessageOf(repackingRes.reason, 'Request failed')}`);
      }

      if (logsRes.status === 'fulfilled') {
        const normalizedLogs = [
          ...asArray<ResortingLogRecord>(logsRes.value?.sqc),
          ...asArray<ResortingLogRecord>(logsRes.value?.qc),
          ...asArray<ResortingLogRecord>(logsRes.value?.numbering),
        ].map((rec) => ({
          ...rec,
          resorting_date: normalizeIsoDate(rec.resorting_date) || asText(rec.resorting_date),
        }));
        setSavedResortingLogs(normalizedLogs);
      } else {
        console.error('Failed to load resorting logs:', logsRes.reason);
        setSavedResortingLogs([]);
        loadErrors.push(`Resorting logs: ${errorMessageOf(logsRes.reason, 'Request failed')}`);
      }

      if (loadErrors.length > 0) {
        setLoadError(`Could not load resorting data: ${loadErrors.join(' | ')}`);
      }
      setResortingHydrationToken((token) => token + 1);
      setAllDataLoaded(true);
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [refreshKey]);

  const syncResortingCoreData = useCallback(() => {
    const seq = (coreFetchSeqRef.current += 1);
    void Promise.allSettled([
      repackingRepository.getAllRepackingData(),
      repackingRepository.getResortingLogs(),
    ]).then(([repackingRes, logsRes]) => {
      if (!isMountedRef.current || seq !== coreFetchSeqRef.current) return;

      if (repackingRes.status === 'fulfilled') {
        const sqcList = asArray<RepackingSqcQcHoldEntry>(repackingRes.value?.sqc);
        const numberingList = asArray<RepackingNumberingEntry>(repackingRes.value?.numbering);
        const nextBottles = asArray<BottleNameItem>(repackingRes.value?.bottleNames);
        setEntries(sqcList);
        setNumberingEntries(numberingList);
        setBottleNames(nextBottles);
      } else {
        console.error('Failed to sync SQC / QC HOLD / Numbering data:', repackingRes.reason);
      }

      if (logsRes.status === 'fulfilled') {
        const normalizedLogs = [
          ...asArray<ResortingLogRecord>(logsRes.value?.sqc),
          ...asArray<ResortingLogRecord>(logsRes.value?.qc),
          ...asArray<ResortingLogRecord>(logsRes.value?.numbering),
        ].map((rec) => ({
          ...rec,
          resorting_date: normalizeIsoDate(rec.resorting_date) || asText(rec.resorting_date),
        }));
        setSavedResortingLogs(normalizedLogs);
      } else {
        console.error('Failed to sync resorting logs:', logsRes.reason);
      }

      const preserveKinds = savingRef.current
        ? new Set<ResortingKind>(['sqc', 'qc', 'numbering'])
        : new Set<ResortingKind>(dirtyResortingKindsRef.current);
      pendingSelectiveHydrationRef.current = preserveKinds.size > 0 ? { preserveKinds } : null;
      setResortingHydrationToken((token) => token + 1);
      setAllDataLoaded(true);
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const unsubscribe = repackingRepository.subscribeSync((detail) => {
      if (detail.source === 'resorting' && detail.originId === syncOriginIdRef.current) {
        return;
      }
      if (detail.dateKey) {
        repackingRepository.invalidateRepackingCache(detail.dateKey);
      }
      if (detail.dates) {
        for (const d of detail.dates) {
          if (d) repackingRepository.invalidateRepackingCache(d);
        }
      }
      repackingRepository.invalidateRepackingCache('');
      syncResortingCoreData();
    });
    return () => {
      isMountedRef.current = false;
      coreFetchSeqRef.current += 1;
      unsubscribe();
    };
  }, [syncResortingCoreData]);

  useEffect(() => {
    const needed: InputSheetKind[] =
      selectedLog.kind === 'pdi' || selectedLog.kind === 'report'
        ? ['pdi']
        : selectedLog.kind === 'packingConversion'
          ? ['packingConversion']
          : selectedLog.kind === 'repacking'
            ? ['repacking']
            : selectedLog.kind === 'rfc'
              ? ['rfc']
              : [];

    const updateActiveSecondaryError = () => {
      const messages = needed
        .map((tab) => secondaryErrorsRef.current[tab])
        .filter((msg): msg is string => Boolean(msg));
      setSecondaryLoadError(messages.length > 0 ? `Could not load tab data: ${messages.join(' | ')}` : '');
    };

    const toFetch = needed.filter(
      (tab) => !loadedSecondaryTabsRef.current.has(tab) && !inFlightSecondaryTabsRef.current.has(tab)
    );
    if (toFetch.length === 0) {
      updateActiveSecondaryError();
      return;
    }

    let active = true;
    for (const tab of toFetch) inFlightSecondaryTabsRef.current.add(tab);
    setSecondaryLoading(true);
    setSecondaryLoadError('');

    const buildBottleNameMap = () => {
      const map = new Map<string, string>();
      for (const b of bottleContextRef.current.bottles) {
        const id = asText(b.id);
        if (id) map.set(id, asText(b.name));
      }
      for (const b of bottleContextRef.current.bottleNames) {
        map.set(String(b.bottle_id), asText(b.bottle_name));
      }
      return map;
    };

    Promise.allSettled(
      toFetch.map(async (tab) => {
        if (tab === 'packingConversion') {
          return { tab, data: await repackingRepository.getPackingConversions({ status: 'all', page_size: 500 }) };
        }
        if (tab === 'rfc') {
          return { tab, data: await repackingRepository.getReturnedStock({ status: 'all', page_size: 2000 }) };
        }
        if (tab === 'pdi') {
          return { tab, data: await repackingRepository.getPdiRecords({ status: 'all', page_size: 2000 }) };
        }
        return { tab, data: await repackingRepository.getRepackingEntries() };
      })
    ).then((results) => {
      if (!active) return;
      const bottleNameMap = buildBottleNameMap();
      const nextRowBottleIds = new Map<string, number>();

      results.forEach((result, idx) => {
        const tab = toFetch[idx];
        inFlightSecondaryTabsRef.current.delete(tab);
        if (result.status !== 'fulfilled') {
          console.error(`Failed to load ${tab} records:`, result.reason);
          const labelMap: Record<InputSheetKind, string> = {
            pdi: 'PDI',
            packingConversion: 'Packing Conversion',
            repacking: 'Repacking',
            rfc: 'Returned Stock',
          };
          secondaryErrorsRef.current[tab] = `${labelMap[tab]}: ${errorMessageOf(result.reason, 'Request failed')}`;
          return;
        }
        delete secondaryErrorsRef.current[tab];
        loadedSecondaryTabsRef.current.add(tab);

        if (dirtyInputKindsRef.current.has(tab)) return;

        if (tab === 'packingConversion') {
          const items = asArray<PackingConversionRecord>(result.value.data);
          for (const rec of items) {
            if (rec.bottle_id != null) nextRowBottleIds.set(`rpk-db-${rec.id}`, Number(rec.bottle_id));
          }
          const hydrated = hydratePackingConversions(items, bottleNameMap);
          setPackingConversionRows(hydrated.rows);
          setPackingSplitRows(hydrated.splits);
          setPackingAutoById({});
          setInputBaselines((prev) => ({
            ...prev,
            packingConversion: {
              rows: JSON.stringify(hydrated.rows),
              continuation: '',
              extras: JSON.stringify({ splits: hydrated.splits, auto: {} }),
            },
          }));
          return;
        }

        if (tab === 'rfc') {
          const items = asArray<ReturnedStockRecord>(result.value.data);
          for (const rec of items) {
            if (rec.bottle_id != null) nextRowBottleIds.set(`rfc-db-${rec.id}`, Number(rec.bottle_id));
          }
          const hydratedRfc = hydrateReturnedStock(items, bottleNameMap);
          setRfcRows(hydratedRfc.rows);
          setInputContinuationById((prev) => {
            const next = { ...prev };
            for (const key of Object.keys(next)) {
              if (key.startsWith(INPUT_SHEET_ID_PREFIX.rfc)) delete next[key];
            }
            return Object.assign(next, hydratedRfc.continuations);
          });
          setInputBaselines((prev) => ({
            ...prev,
            rfc: {
              rows: JSON.stringify(hydratedRfc.rows),
              continuation: continuationSnapshot(hydratedRfc.continuations, 'rfc'),
            },
          }));
          return;
        }

        if (tab === 'pdi') {
          const items = asArray<PdiRecord>(result.value.data);
          for (const rec of items) {
            if (rec.bottle_id != null) nextRowBottleIds.set(`pdi-db-${rec.id}`, Number(rec.bottle_id));
          }
          const hydratedPdi = hydratePdiRows(items, bottleNameMap);
          setPdiRows(hydratedPdi.rows);
          setInputContinuationById((prev) => {
            const next = { ...prev };
            for (const key of Object.keys(next)) {
              if (key.startsWith(INPUT_SHEET_ID_PREFIX.pdi)) delete next[key];
            }
            return Object.assign(next, hydratedPdi.continuations);
          });
          setInputBaselines((prev) => ({
            ...prev,
            pdi: {
              rows: JSON.stringify(hydratedPdi.rows),
              continuation: continuationSnapshot(hydratedPdi.continuations, 'pdi'),
            },
          }));
          return;
        }

        const items = asArray<RepackingEntryRecord>(result.value.data);
        for (const rec of items) {
          if (rec.bottle_id != null) nextRowBottleIds.set(`rep-db-${rec.id}`, Number(rec.bottle_id));
        }
        const hydratedRepacking = hydrateRepackingRows(items, bottleNameMap);
        setRepackingRows(hydratedRepacking.rows);
        setInputContinuationById((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (key.startsWith(INPUT_SHEET_ID_PREFIX.repacking)) delete next[key];
          }
          return Object.assign(next, hydratedRepacking.continuations);
        });
        setInputBaselines((prev) => ({
          ...prev,
          repacking: {
            rows: JSON.stringify(hydratedRepacking.rows),
            continuation: continuationSnapshot(hydratedRepacking.continuations, 'repacking'),
          },
        }));
      });

      for (const [rowId, bottleId] of nextRowBottleIds) {
        hydratedRowBottleIdsRef.current.set(rowId, bottleId);
      }

      updateActiveSecondaryError();
      setSecondaryLoading(false);
    });

    return () => {
      active = false;
      for (const tab of toFetch) inFlightSecondaryTabsRef.current.delete(tab);
    };
  }, [selectedLog.kind, refreshKey]);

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

  const bottleIdByName = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of bottleNames) {
      const name = asText(b.bottle_name).toLowerCase();
      const id = Number(b.bottle_id);
      if (name && Number.isFinite(id) && id > 0) map.set(name, id);
    }
    for (const b of bottles) {
      const name = asText(b.name).toLowerCase();
      const id = Number(b.id);
      if (name && Number.isFinite(id) && id > 0 && !map.has(name)) map.set(name, id);
    }
    return map;
  }, [bottles, bottleNames]);

  const bottleOptions = useMemo(() => {
    const names = new Map<string, string>();
    const add = (name: unknown) => {
      const text = asText(name);
      if (!text) return;
      const key = text.toLowerCase();
      if (!names.has(key)) names.set(key, text);
    };
    for (const b of bottles) add(b.name);
    for (const b of bottleNames) add(b.bottle_name);
    for (const e of entries) add(bottleNameFor(e, bottleLookup));
    for (const e of numberingEntries) add(bottleNameFor(e, bottleLookup));
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [bottleLookup, bottleNames, bottles, entries, numberingEntries]);

  /**
   * Bottle Master carries identity only, so Pack Size / Pack Type are learned
   * from the saved production entries for each bottle name. Selecting a bottle
   * can therefore auto-fill both when the bottle has been packed before.
   */
  const bottlePackLookup = useMemo(() => {
    const map = new Map<string, { packSize: string; packType: string }>();
    const add = (name: unknown, packSize: unknown, packType: unknown) => {
      const key = asText(name).toLowerCase();
      const size = asNum(packSize);
      const type = asText(packType);
      if (!key || (size <= 0 && !type)) return;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { packSize: size > 0 ? String(size) : '', packType: type });
        return;
      }
      // Merge across saved rows: an older entry may carry only one of the two.
      if (!existing.packSize && size > 0) existing.packSize = String(size);
      if (!existing.packType && type) existing.packType = type;
    };
    for (const e of entries) {
      add(bottleNameFor(e, bottleLookup), e.pcs_per_pack, packTypeOf(e));
    }
    for (const e of numberingEntries) {
      add(bottleNameFor(e, bottleLookup), e.pcs_per_pack, packTypeOf(e));
    }
    return map;
  }, [bottleLookup, entries, numberingEntries]);

  const selectedCategory: CategoryKind = selectedLog?.kind ?? 'sqc';
  const showResortingReport = isResortingKind(selectedCategory);

  interface PdiRow {
    id: string; dbId?: number; entryId?: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; defect: string; resortingDate: string; shift: string; okQty: string; rejected: string; balance: string; remarks: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  interface PackingConversionRow {
    id: string; dbId?: number; leg1DbId?: number; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; shift: string; repackSize: string; repackType: string; repackCartons: string; okQty: string; rejected: string; balance: string; remark: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  /** A user-added conversion leg under a Packing Conversion parent row. */
  interface PackingSplitRow {
    id: string;
    dbLegId?: number;
    parentId: string;
    date: string;
    repackSize: string;
    repackType: string;
    repackCartons: string;
    rejected: string;
    remark: string;
  }
  /** Editable state of one automatic bottle-based continuation leg. */
  interface PackingAutoLegState {
    date: string;
    repackSize: string;
    repackType: string;
    repackCartons: string;
    rejected: string;
    remark: string;
  }
  interface RfcRow {
    id: string; dbId?: number; entryId?: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; defect: string; resortingDate: string; shift: string; okQty: string; rejected: string; balance: string; remarks: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  /** Repacking tab uses the same editable columns as Returned Stock, persisted in sqc.repacking_entries. */
  interface RepackingRow {
    id: string; dbId?: string; entryId?: string; date: string; batchId: string; bottleName: string; packSize: string; packType: string;
    cartons: string; bottles: string; defect: string; resortingDate: string; shift: string; okQty: string; rejected: string; balance: string; remarks: string;
    checked: boolean; status: 'pending' | 'completed';
  }
  const compareDailyRecords = <T extends { id: number | string; resorting_date: string | null }>(a: T, b: T): number => {
    const da = a.resorting_date || '';
    const db = b.resorting_date || '';
    if (da !== db) return da.localeCompare(db);
    const na = typeof a.id === 'number' ? a.id : Number(a.id);
    const nb = typeof b.id === 'number' ? b.id : Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a.id).localeCompare(String(b.id));
  };
  const groupEntryRecords = <
    TRec extends { id: number | string; entry_id: string; resorting_date: string | null; remarks: string | null },
    TRow extends { id: string }
  >(
    records: TRec[],
    mapDay1: (day1: TRec) => TRow,
    dayDateOf: (rec: TRec, day1: TRec) => string,
    dayOkOf: (rec: TRec) => number,
    dayRejectedOf: (rec: TRec) => number
  ): { rows: TRow[]; continuations: Record<string, InputContinuationState> } => {
    const groups = new Map<string, TRec[]>();
    for (const rec of records) {
      const key = rec.entry_id || String(rec.id);
      const list = groups.get(key);
      if (list) list.push(rec);
      else groups.set(key, [rec]);
    }
    const rows: TRow[] = [];
    const continuations: Record<string, InputContinuationState> = {};
    for (const group of groups.values()) {
      const ordered = [...group].sort(compareDailyRecords);
      const day1 = ordered[0];
      const parentRow = mapDay1(day1);
      rows.push(parentRow);
      for (let i = 1; i < ordered.length; i += 1) {
        const rec = ordered[i];
        continuations[`${parentRow.id}#${i}`] = {
          dbId: rec.id,
          date: dayDateOf(rec, day1),
          okQty: dayOkOf(rec),
          rejected: dayRejectedOf(rec),
          remarks: rec.remarks ?? '',
        };
      }
    }
    return { rows, continuations };
  };
  const pdiRecordToUi = (
    rec: PdiRecord,
    nameById: Map<string, string>
  ): PdiRow => {
    const bottleName = asText(rec.bottle_name) || (rec.bottle_id != null ? nameById.get(String(rec.bottle_id)) ?? '' : '');
    const pdiDate = normalizeIsoDate(rec.pdi_date) || asText(rec.pdi_date);
    const resortingDate = normalizeIsoDate(rec.resorting_date) || pdiDate;
    const row: PdiRow = {
      id: `pdi-db-${rec.id}`,
      dbId: rec.id,
      entryId: rec.entry_id,
      date: pdiDate,
      batchId: rec.batch_id ?? '',
      bottleName,
      packSize: rec.pack_size ?? '',
      packType: rec.pack_type ?? '',
      cartons: rec.cartons != null ? String(rec.cartons) : '',
      bottles: rec.bottles != null ? String(rec.bottles) : '',
      defect: '',
      resortingDate,
      shift: '',
      okQty: rec.ok_qty > 0 ? String(rec.ok_qty) : '',
      rejected: rec.rejected > 0 ? String(rec.rejected) : '',
      balance: rec.balance != null ? String(rec.balance) : '',
      remarks: rec.remarks ?? '',
      checked: false,
      status: rec.status === 'completed' ? 'completed' : 'pending',
    };
    return applyInputRowCalculations(row, row.cartons);
  };
  const hydratePdiBatch = (
    records: PdiRecord[],
    nameById: Map<string, string>
  ): { rows: PdiRow[]; continuations: Record<string, InputContinuationState> } =>
    groupEntryRecords(
      records,
      (day1) => pdiRecordToUi(day1, nameById),
      (rec, day1) =>
        normalizeIsoDate(rec.resorting_date) ||
        normalizeIsoDate(day1.resorting_date) ||
        normalizeIsoDate(day1.pdi_date) ||
        asText(day1.pdi_date),
      (rec) => rec.ok_qty ?? 0,
      (rec) => rec.rejected ?? 0
    );
  const hydratePdiRows = (
    records: PdiRecord[],
    nameById: Map<string, string>
  ): { rows: PdiRow[]; continuations: Record<string, InputContinuationState> } => {
    const hydrated = hydratePdiBatch(records, nameById);
    if (hydrated.rows.length === 0 || !hydrated.rows.some((r) => r.status === 'pending')) {
      hydrated.rows.push(emptyPdiRow());
    }
    return hydrated;
  };
  const repackingRecordToUi = (
    rec: RepackingEntryRecord,
    nameById: Map<string, string>
  ): RepackingRow => {
    const bottleName = asText(rec.bottle_name) || (rec.bottle_id != null ? nameById.get(String(rec.bottle_id)) ?? '' : '');
    const entryDate = normalizeIsoDate(rec.entry_date) || todayIsoDate();
    const resortingDate = normalizeIsoDate(rec.resorting_date) || entryDate;
    const row: RepackingRow = {
      id: `rep-db-${rec.id}`,
      dbId: rec.id,
      entryId: rec.entry_id,
      date: entryDate,
      batchId: rec.batch_id ?? '',
      bottleName,
      packSize: rec.pack_size != null ? String(rec.pack_size) : '',
      packType: rec.pack_type ?? '',
      cartons: rec.cartons != null ? String(rec.cartons) : '',
      bottles: rec.bottles != null ? String(rec.bottles) : '',
      defect: '',
      resortingDate,
      shift: '',
      okQty: (rec.ok_qty ?? 0) > 0 ? String(rec.ok_qty) : '',
      rejected: (rec.rejected ?? 0) > 0 ? String(rec.rejected) : '',
      balance: rec.balance != null ? String(rec.balance) : '',
      remarks: rec.remarks ?? '',
      checked: false,
      status: rec.status === 'completed' ? 'completed' : 'pending',
    };
    return applyInputRowCalculations(row, row.cartons);
  };
  const hydrateRepackingBatch = (
    records: RepackingEntryRecord[],
    nameById: Map<string, string>
  ): { rows: RepackingRow[]; continuations: Record<string, InputContinuationState> } =>
    groupEntryRecords(
      records,
      (day1) => repackingRecordToUi(day1, nameById),
      (rec, day1) =>
        normalizeIsoDate(rec.resorting_date) ||
        normalizeIsoDate(day1.resorting_date) ||
        normalizeIsoDate(day1.entry_date) ||
        todayIsoDate(),
      (rec) => rec.ok_qty ?? 0,
      (rec) => rec.rejected ?? 0
    );
  const hydrateRepackingRows = (
    records: RepackingEntryRecord[],
    nameById: Map<string, string>
  ): { rows: RepackingRow[]; continuations: Record<string, InputContinuationState> } => {
    const hydrated = hydrateRepackingBatch(records, nameById);
    if (hydrated.rows.length === 0 || !hydrated.rows.some((r) => r.status === 'pending')) {
      hydrated.rows.push(emptyRepackingRow());
    }
    return hydrated;
  };
  const emptyPdiRow = (): PdiRow => ({
    id: logId('pdi'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', defect: '', resortingDate: todayIsoDate(), shift: '', okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const emptyPackingConversionRow = (): PackingConversionRow => ({
    id: logId('rpk'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', shift: '', repackSize: '', repackType: '', repackCartons: '', okQty: '', rejected: '', balance: '', remark: '',
    checked: false, status: 'pending',
  });
  const packingRecordToUi = (
    rec: PackingConversionRecord,
    nameById: Map<string, string>
  ): { row: PackingConversionRow; splits: PackingSplitRow[] } => {
    const rowId = `rpk-db-${rec.id}`;
    const leg1 = rec.legs[0];
    const entryDate = normalizeIsoDate(rec.entry_date) || asText(rec.entry_date);
    const row: PackingConversionRow = {
      id: rowId,
      dbId: rec.id,
      leg1DbId: leg1?.id,
      date: entryDate,
      batchId: rec.batch_id,
      bottleName: asText(rec.bottle_name) || nameById.get(String(rec.bottle_id)) || '',
      packSize: String(rec.pack_size),
      packType: rec.pack_type,
      cartons: String(rec.cartons),
      bottles: String(rec.source_bottles),
      shift: '',
      repackSize: leg1 ? String(leg1.repack_size) : '',
      repackType: leg1 ? leg1.repack_type : '',
      repackCartons: leg1 && leg1.repack_cartons > 0 ? String(leg1.repack_cartons) : '',
      okQty: leg1 && leg1.ok_bottles > 0 ? String(leg1.ok_bottles) : '',
      rejected: leg1 && leg1.rejected_bottles > 0 ? String(leg1.rejected_bottles) : '',
      balance: leg1 ? String(leg1.remaining_source_bottles) : String(rec.source_bottles),
      remark: leg1?.remark ?? '',
      checked: false,
      status: rec.status,
    };
    const splits: PackingSplitRow[] = rec.legs.slice(1).map((leg) => ({
      id: `rpk-split-db-${leg.id}`,
      dbLegId: leg.id,
      parentId: rowId,
      date: entryDate,
      repackSize: String(leg.repack_size),
      repackType: leg.repack_type,
      repackCartons: leg.repack_cartons > 0 ? String(leg.repack_cartons) : '',
      rejected: leg.rejected_bottles > 0 ? String(leg.rejected_bottles) : '',
      remark: leg.remark ?? '',
    }));
    return { row, splits };
  };
  const hydratePackingConversions = (
    records: PackingConversionRecord[],
    nameById: Map<string, string>
  ): { rows: PackingConversionRow[]; splits: Record<string, PackingSplitRow[]> } => {
    const rows: PackingConversionRow[] = [];
    const splits: Record<string, PackingSplitRow[]> = {};
    for (const rec of records) {
      const mapped = packingRecordToUi(rec, nameById);
      rows.push(mapped.row);
      if (mapped.splits.length > 0) splits[mapped.row.id] = mapped.splits;
    }
    if (rows.length === 0 || !rows.some((r) => r.status === 'pending')) {
      rows.push(emptyPackingConversionRow());
    }
    return { rows, splits };
  };
  const emptyRfcRow = (): RfcRow => ({
    id: logId('rfc'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', defect: '', resortingDate: todayIsoDate(), shift: '', okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const rfcRecordToUi = (
    rec: ReturnedStockRecord,
    nameById: Map<string, string>
  ): RfcRow => {
    const bottleName = asText(rec.bottle_name) || (rec.bottle_id != null ? nameById.get(String(rec.bottle_id)) ?? '' : '');
    const entryDate = normalizeIsoDate(rec.entry_date) || asText(rec.entry_date);
    const resortingDate = normalizeIsoDate(rec.resorting_date) || entryDate;
    const row: RfcRow = {
      id: `rfc-db-${rec.id}`,
      dbId: rec.id,
      entryId: rec.entry_id,
      date: entryDate,
      batchId: rec.batch_id || '',
      bottleName,
      packSize: String(rec.pack_size),
      packType: rec.pack_type || '',
      cartons: String(rec.cartons),
      bottles: String(rec.bottles),
      defect: (rec.defect_names ?? []).join(', '),
      resortingDate,
      shift: '',
      okQty: rec.ok_cartons > 0 ? String(rec.ok_cartons) : '',
      rejected: rec.rejected_cartons > 0 ? String(rec.rejected_cartons) : '',
      balance: String(rec.balance_cartons),
      remarks: rec.remarks ?? '',
      checked: false,
      status: rec.status,
    };
    return applyInputRowCalculations(row, row.cartons);
  };
  const hydrateReturnedStockBatch = (
    records: ReturnedStockRecord[],
    nameById: Map<string, string>
  ): { rows: RfcRow[]; continuations: Record<string, InputContinuationState> } =>
    groupEntryRecords(
      records,
      (day1) => rfcRecordToUi(day1, nameById),
      (rec, day1) =>
        normalizeIsoDate(rec.resorting_date) ||
        normalizeIsoDate(day1.resorting_date) ||
        normalizeIsoDate(day1.entry_date) ||
        asText(day1.entry_date),
      (rec) => rec.ok_cartons ?? 0,
      (rec) => rec.rejected_cartons ?? 0
    );
  const hydrateReturnedStock = (
    records: ReturnedStockRecord[],
    nameById: Map<string, string>
  ): { rows: RfcRow[]; continuations: Record<string, InputContinuationState> } => {
    const hydrated = hydrateReturnedStockBatch(records, nameById);
    if (hydrated.rows.length === 0 || !hydrated.rows.some((r) => r.status === 'pending')) {
      hydrated.rows.push(emptyRfcRow());
    }
    return hydrated;
  };
  const emptyRepackingRow = (): RepackingRow => ({
    id: logId('rep'), date: todayIsoDate(), batchId: '', bottleName: '', packSize: '', packType: '',
    cartons: '', bottles: '', defect: '', resortingDate: todayIsoDate(), shift: '', okQty: '', rejected: '', balance: '', remarks: '',
    checked: false, status: 'pending',
  });
  const [pdiRows, setPdiRows] = useState<PdiRow[]>([emptyPdiRow()]);
  const [packingConversionRows, setPackingConversionRows] = useState<PackingConversionRow[]>([emptyPackingConversionRow()]);
  /** Manual split legs keyed by their Packing Conversion parent row id. */
  const [packingSplitRows, setPackingSplitRows] = useState<Record<string, PackingSplitRow[]>>({});
  /** Automatic bottle-based continuation legs keyed by `${parentId}#${depth}`. */
  const [packingAutoById, setPackingAutoById] = useState<Record<string, PackingAutoLegState>>({});
  const [rfcRows, setRfcRows] = useState<RfcRow[]>([emptyRfcRow()]);
  const [repackingRows, setRepackingRows] = useState<RepackingRow[]>([emptyRepackingRow()]);
  /** Linked balance-continuation rows for the local input sheets. */
  const [inputContinuationById, setInputContinuationById] = useState<Record<string, InputContinuationState>>({});
  /** Which PDI defect cell has its popover open (one at a time). */
  const [activeDefectCellKey, setActiveDefectCellKey] = useState<string | null>(null);
  /** Packing Conversion manual splits + bottle continuations, for dirty checks. */
  const packingExtrasSnapshot = () =>
    JSON.stringify({ splits: packingSplitRows, auto: packingAutoById });
  /**
   * Snapshot of each input sheet as it stood at the last Save / Refresh. The
   * amber badge is derived from these, so undoing an edit (revert) also clears
   * it without an explicit "discard" action. Continuation rows are included so
   * adding, editing or reverting a child row also toggles the badge.
   */
  const [inputBaselines, setInputBaselines] = useState<Record<InputSheetKind, InputSheetBaseline>>(() => ({
    pdi: { rows: JSON.stringify(pdiRows), continuation: continuationSnapshot(inputContinuationById, 'pdi') },
    packingConversion: {
      rows: JSON.stringify(packingConversionRows),
      continuation: '',
      extras: packingExtrasSnapshot(),
    },
    repacking: { rows: JSON.stringify(repackingRows), continuation: continuationSnapshot(inputContinuationById, 'repacking') },
    rfc: { rows: JSON.stringify(rfcRows), continuation: continuationSnapshot(inputContinuationById, 'rfc') },
  }));
  /** Baseline row objects keyed by row id, parsed once per baseline change. */
  const inputRowBaselineMaps = useMemo(() => {
    const build = (kind: InputSheetKind) => {
      const map = new Map<string, Record<string, unknown>>();
      try {
        const parsed: unknown = JSON.parse(inputBaselines[kind].rows);
        if (Array.isArray(parsed)) {
          for (const row of parsed) {
            if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') {
              map.set((row as { id: string }).id, row as Record<string, unknown>);
            }
          }
        }
      } catch {
        // A malformed snapshot simply means nothing is highlighted.
      }
      return map;
    };
    return {
      pdi: build('pdi'),
      packingConversion: build('packingConversion'),
      repacking: build('repacking'),
      rfc: build('rfc'),
    };
  }, [inputBaselines]);
  /** Baseline continuation objects keyed by `${row.id}#${depth}`. */
  const inputContinuationBaselineMaps = useMemo(() => {
    const build = (kind: InputSheetKind) => {
      const map = new Map<string, Record<string, unknown>>();
      try {
        const parsed: unknown = JSON.parse(inputBaselines[kind].continuation);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && typeof entry[1] === 'object') {
              map.set(entry[0], entry[1] as Record<string, unknown>);
            }
          }
        }
      } catch {
        // A malformed snapshot simply means nothing is highlighted.
      }
      return map;
    };
    return {
      pdi: build('pdi'),
      packingConversion: build('packingConversion'),
      repacking: build('repacking'),
      rfc: build('rfc'),
    };
  }, [inputBaselines]);
  /** Baseline objects for Packing Conversion manual splits and auto legs. */
  const packingBaselineExtras = useMemo(() => {
    const splitMap = new Map<string, Record<string, unknown>>();
    const autoMap = new Map<string, Record<string, unknown>>();
    try {
      const parsed = JSON.parse(inputBaselines.packingConversion.extras ?? '{}') as {
        splits?: Record<string, PackingSplitRow[]>;
        auto?: Record<string, PackingAutoLegState>;
      };
      for (const list of Object.values(parsed.splits ?? {})) {
        for (const split of list) splitMap.set(split.id, split as unknown as Record<string, unknown>);
      }
      for (const [key, state] of Object.entries(parsed.auto ?? {})) {
        autoMap.set(key, state as unknown as Record<string, unknown>);
      }
    } catch {
      // A malformed snapshot simply means nothing is highlighted.
    }
    return { splitMap, autoMap };
  }, [inputBaselines]);

  const editedInputRowIdsByKind = useMemo(() => {
    const buildSet = (kind: InputSheetKind, rows: ReadonlyArray<{ id: string }>) => {
      const base = inputRowBaselineMaps[kind];
      const set = new Set<string>();
      for (const row of rows) {
        if (!shallowEqualRecord(base.get(row.id), row as unknown as Record<string, unknown>)) {
          set.add(row.id);
        }
      }
      return set;
    };
    return {
      pdi: buildSet('pdi', pdiRows),
      packingConversion: buildSet('packingConversion', packingConversionRows),
      repacking: buildSet('repacking', repackingRows),
      rfc: buildSet('rfc', rfcRows),
    };
  }, [inputRowBaselineMaps, packingConversionRows, pdiRows, repackingRows, rfcRows]);

  const editedContinuationKeysByKind = useMemo(() => {
    const buildSet = (kind: InputSheetKind) => {
      const base = inputContinuationBaselineMaps[kind];
      const prefix = INPUT_SHEET_ID_PREFIX[kind];
      const set = new Set<string>();
      for (const [key, state] of Object.entries(inputContinuationById)) {
        if (!key.startsWith(prefix)) continue;
        if (!shallowEqualRecord(base.get(key), state as unknown as Record<string, unknown>)) {
          set.add(key);
        }
      }
      for (const key of base.keys()) {
        if (!(key in inputContinuationById)) set.add(key);
      }
      return set;
    };
    return {
      pdi: buildSet('pdi'),
      packingConversion: buildSet('packingConversion'),
      repacking: buildSet('repacking'),
      rfc: buildSet('rfc'),
    };
  }, [inputContinuationBaselineMaps, inputContinuationById]);

  const editedPackingExtras = useMemo(() => {
    const splitIds = new Set<string>();
    const autoKeys = new Set<string>();
    let totalSplits = 0;
    for (const list of Object.values(packingSplitRows)) {
      for (const split of list) {
        totalSplits += 1;
        if (!shallowEqualRecord(packingBaselineExtras.splitMap.get(split.id), split as unknown as Record<string, unknown>)) {
          splitIds.add(split.id);
        }
      }
    }
    const hasDeletedSplit = totalSplits !== packingBaselineExtras.splitMap.size;
    for (const [key, state] of Object.entries(packingAutoById)) {
      if (!shallowEqualRecord(packingBaselineExtras.autoMap.get(key), state as unknown as Record<string, unknown>)) {
        autoKeys.add(key);
      }
    }
    for (const key of packingBaselineExtras.autoMap.keys()) {
      if (!(key in packingAutoById)) autoKeys.add(key);
    }
    return { splitIds, autoKeys, hasChanges: splitIds.size > 0 || hasDeletedSplit || autoKeys.size > 0 };
  }, [packingAutoById, packingBaselineExtras, packingSplitRows]);

  const dirtyInputKinds = useMemo(() => {
    const next = new Set<InputSheetKind>();
    if (
      pdiRows.length !== inputRowBaselineMaps.pdi.size
      || editedInputRowIdsByKind.pdi.size > 0
      || editedContinuationKeysByKind.pdi.size > 0
    ) next.add('pdi');
    if (
      packingConversionRows.length !== inputRowBaselineMaps.packingConversion.size
      || editedInputRowIdsByKind.packingConversion.size > 0
      || editedPackingExtras.hasChanges
    ) next.add('packingConversion');
    if (
      repackingRows.length !== inputRowBaselineMaps.repacking.size
      || editedInputRowIdsByKind.repacking.size > 0
      || editedContinuationKeysByKind.repacking.size > 0
    ) next.add('repacking');
    if (
      rfcRows.length !== inputRowBaselineMaps.rfc.size
      || editedInputRowIdsByKind.rfc.size > 0
      || editedContinuationKeysByKind.rfc.size > 0
    ) next.add('rfc');
    dirtyInputKindsRef.current = next;
    return next;
  }, [
    editedContinuationKeysByKind,
    editedInputRowIdsByKind,
    editedPackingExtras.hasChanges,
    inputRowBaselineMaps,
    packingConversionRows.length,
    pdiRows.length,
    repackingRows.length,
    rfcRows.length,
  ]);

  const packingSplitIsEdited = (split: PackingSplitRow): boolean =>
    editedPackingExtras.splitIds.has(split.id);
  const packingAutoIsEdited = (key: string): boolean =>
    editedPackingExtras.autoKeys.has(key);
  /** True when a local input row differs from the last Save / Refresh copy. */
  const inputRowIsEdited = (kind: InputSheetKind, row: { id: string }): boolean =>
    editedInputRowIdsByKind[kind].has(row.id);
  /** True when one continuation row differs from (or was removed since) its saved copy. */
  const inputContinuationIsEdited = (kind: InputSheetKind, key: string): boolean =>
    editedContinuationKeysByKind[kind].has(key);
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
    for (const e of entries) add(e.job_id, bottleNameFor(e, bottleLookup), e.pcs_per_pack, packTypeOf(e), e.defective_bottles);
    for (const e of numberingEntries) add(e.job_id, bottleNameFor(e, bottleLookup), e.pcs_per_pack, packTypeOf(e), 0);
    return map;
  }, [entries, numberingEntries, bottleLookup]);

  /**
   * Every Pack Type saved for a Batch ID. `batchLookup` keeps only the first
   * sighting of a batch, so a batch with several pack types would otherwise
   * collapse to one option. This map preserves all distinct saved values.
   */
  const packTypesByBatchId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const add = (jobId: unknown, packType: unknown) => {
      const id = asText(jobId).trim().toLowerCase();
      const type = asText(packType);
      if (!id || !type) return;
      const existing = map.get(id);
      if (existing) existing.add(type);
      else map.set(id, new Set([type]));
    };
    for (const e of entries) add(e.job_id, packTypeOf(e));
    for (const e of numberingEntries) add(e.job_id, packTypeOf(e));
    return map;
  }, [entries, numberingEntries]);

  /** Saved pack types for a batch, or null when the batch has none. */
  const batchPackTypes = (batchId: string): string[] | null => {
    const set = packTypesByBatchId.get(batchId.trim().toLowerCase());
    if (!set || set.size === 0) return null;
    return [...set].sort((a, b) => a.localeCompare(b));
  };

  /**
   * Batch-specific options when known, otherwise the full Packing Master list.
   * A value already on the row is always retained so it never disappears.
   */
  const packTypeOptionsFor = (row: { batchId: string; packType: string }): string[] => {
    const options = batchPackTypes(row.batchId) ?? packingMasterPackTypes;
    if (row.packType && !options.some((type) => type.toLowerCase() === row.packType.toLowerCase())) {
      return [...options, row.packType];
    }
    return options;
  };

  /** Repack Type always offers the full Packing Master list (never batch-filtered). */
  const repackTypeOptionsFor = (row: { repackType: string }): string[] => {
    if (row.repackType && !packingMasterPackTypes.some((type) => type.toLowerCase() === row.repackType.toLowerCase())) {
      return [...packingMasterPackTypes, row.repackType];
    }
    return packingMasterPackTypes;
  };

  /** Batch ID fills Bottle / Pack Size and chooses from the batch's pack types. */
  const applyBatchMatch = <
    T extends { batchId: string; bottleName: string; packSize: string; packType: string }
  >(row: T): T => {
    const hit = batchLookup.get(row.batchId.trim().toLowerCase());
    let next = row;
    if (hit) {
      next = {
        ...next,
        bottleName: hit.bottleName || next.bottleName,
        packSize: hit.packSize || next.packSize,
      };
    }
    const types = batchPackTypes(row.batchId);
    if (types) {
      if (types.length === 1) {
        next = { ...next, packType: types[0] };
      } else if (!types.some((type) => type.toLowerCase() === next.packType.toLowerCase())) {
        next = { ...next, packType: '' };
      }
    }
    return next;
  };

  /** Shared Bottles / Balance / carton-split calculations for input rows. */
  const applyInputRowCalculations = <
    T extends {
      packSize: string;
      cartons: string;
      bottles: string;
      okQty: string;
      rejected: string;
      balance: string;
    }
  >(row: T, cartonTotal: string): T => {
    const next = { ...row };
    next.bottles = autoBottlesFor(next.packSize, next.cartons);
    if (cartonTotal.trim() !== '') {
      const split = clampCartonSplit(
        asNum(cartonTotal),
        asNum(next.okQty),
        asNum(next.rejected)
      );
      if (split.ok !== asNum(next.okQty)) next.okQty = String(split.ok);
      if (split.rejected !== asNum(next.rejected)) next.rejected = String(split.rejected);
    }
    next.balance = autoCartonBalance(cartonTotal, next.okQty, next.rejected);
    return next;
  };

  /** Auto-fill Pack Size / Pack Type from the bottle chosen in the combobox. */
  const applyBottleOption = <
    T extends { bottleName: string; packSize: string; packType: string }
  >(row: T, bottleName: string): T => {
    const pack = bottlePackLookup.get(bottleName.trim().toLowerCase());
    if (!pack) return row;
    return {
      ...row,
      packSize: pack.packSize || row.packSize,
      packType: pack.packType || row.packType,
    };
  };

  const computeInputContinuationChain = useCallback((
    parentId: string,
    totalCartons: number,
    parentOk: string,
    parentRejected: string
  ): InputContinuationRow[] => {
    const rows: InputContinuationRow[] = [];
    let opening = Math.max(0, totalCartons - asNum(parentOk) - asNum(parentRejected));
    let progress = asNum(parentOk) + asNum(parentRejected);
    let depth = 0;
    while (opening > 0 && progress > 0) {
      depth += 1;
      const key = `${parentId}#${depth}`;
      const state = inputContinuationById[key] ?? defaultInputContinuation();
      const split = clampCartonSplit(opening, state.okQty, state.rejected);
      const okQty = split.ok;
      const rejected = split.rejected;
      const balance = Math.max(0, opening - okQty - rejected);
      rows.push({
        key,
        dbId: state.dbId,
        depth,
        openingCartons: opening,
        date: state.date,
        okQty,
        rejected,
        remarks: state.remarks,
        balance,
      });
      progress = okQty + rejected;
      opening = balance;
    }
    return rows;
  }, [inputContinuationById]);

  const inputContinuationChainByRowId = useMemo(() => {
    const map = new Map<string, { sig: string; chain: InputContinuationRow[] }>();
    const addRows = (rows: ReadonlyArray<{ id: string; cartons: string; okQty: string; rejected: string }>) => {
      for (const r of rows) {
        const total = asNum(r.cartons);
        const chain = computeInputContinuationChain(r.id, total, r.okQty, r.rejected);
        map.set(r.id, { sig: `${total}|${r.okQty}|${r.rejected}`, chain });
      }
    };
    addRows(pdiRows);
    addRows(repackingRows);
    addRows(rfcRows);
    return map;
  }, [computeInputContinuationChain, pdiRows, repackingRows, rfcRows]);

  /** Builds (or returns cached) visible continuation chain for one local input row. */
  const buildInputContinuationChain = useCallback((
    parentId: string,
    totalCartons: number,
    parentOk: string,
    parentRejected: string
  ): InputContinuationRow[] => {
    const cached = inputContinuationChainByRowId.get(parentId);
    if (cached && cached.sig === `${totalCartons}|${parentOk}|${parentRejected}`) {
      return cached.chain;
    }
    return computeInputContinuationChain(parentId, totalCartons, parentOk, parentRejected);
  }, [computeInputContinuationChain, inputContinuationChainByRowId]);

  const removeInputContinuations = (parentId: string) => {
    setInputContinuationById((prev) => {
      const prefix = `${parentId}#`;
      if (!Object.keys(prev).some((key) => key.startsWith(prefix))) return prev;
      const next = { ...prev };
      for (const key of Object.keys(next)) {
        if (key.startsWith(prefix)) delete next[key];
      }
      return next;
    });
  };

  /**
   * Re-clamp every continuation from `fromDepth` down the chain and drop rows
   * that no longer fit. Mirrors the report sheet's cascadeChildProgress.
   */
  const cascadeInputContinuations = (parentId: string, fromDepth: number, openingCartons: number) => {
    setInputContinuationById((prev) => {
      const prefix = `${parentId}#`;
      let maxDepth = fromDepth - 1;
      for (const key of Object.keys(prev)) {
        if (!key.startsWith(prefix)) continue;
        const suffix = key.slice(prefix.length);
        if (/^\d+$/.test(suffix)) maxDepth = Math.max(maxDepth, Number(suffix));
      }
      let next = prev;
      let opening = Math.max(0, openingCartons);
      for (let depth = fromDepth; depth <= maxDepth; depth += 1) {
        const key = `${prefix}${depth}`;
        const state = prev[key];
        if (!state) {
          if (next === prev) next = { ...prev };
          for (let deeper = depth; deeper <= maxDepth; deeper += 1) delete next[`${prefix}${deeper}`];
          break;
        }
        const split = clampCartonSplit(opening, state.okQty, state.rejected);
        const okQty = split.ok;
        const rejected = split.rejected;
        if (opening <= 0 || (okQty === 0 && rejected === 0)) {
          if (next === prev) next = { ...prev };
          for (let deeper = depth; deeper <= maxDepth; deeper += 1) delete next[`${prefix}${deeper}`];
          break;
        }
        if (next === prev) next = { ...prev };
        next[key] = { ...state, okQty, rejected };
        opening -= okQty + rejected;
      }
      return next;
    });
  };

  /** Parent cartons/progress changed: rebuild or clear its continuation chain. */
  const syncInputContinuationsForParent = (
    parentId: string,
    cartonTotal: string,
    okQty: string,
    rejected: string
  ) => {
    const progress = asNum(okQty) + asNum(rejected);
    if (progress <= 0 || cartonTotal.trim() === '') {
      removeInputContinuations(parentId);
      return;
    }
    cascadeInputContinuations(parentId, 1, Math.max(0, asNum(cartonTotal) - progress));
  };

  /** Edit one continuation row, clamping it and cascading into deeper rows. */
  const updateInputContinuation = (
    parentId: string,
    depth: number,
    openingCartons: number,
    patch: Partial<InputContinuationState>
  ) => {
    const key = `${parentId}#${depth}`;
    const current = inputContinuationById[key] ?? defaultInputContinuation();
    const merged = { ...current, ...patch };
    const split = clampCartonSplit(openingCartons, merged.okQty, merged.rejected);
    const okQty = split.ok;
    const rejected = split.rejected;
    const nextState: InputContinuationState = { ...merged, okQty, rejected };
    // A child reverted to its untouched defaults should disappear from state so
    // the unsaved badge clears exactly like a row-level revert.
    const isDefault = okQty === 0 && rejected === 0
      && nextState.remarks === '' && nextState.date === todayIsoDate();
    setInputContinuationById((prev) => {
      if (isDefault) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: nextState };
    });
    if (patch.okQty !== undefined || patch.rejected !== undefined) {
      cascadeInputContinuations(parentId, depth + 1, Math.max(0, openingCartons - okQty - rejected));
    }
  };

  /** Leaf balance of a row's whole continuation chain. */
  const inputLeafBalance = (
    parentId: string,
    cartonTotal: number,
    okQty: string,
    rejected: string
  ): number => {
    const chain = buildInputContinuationChain(parentId, cartonTotal, okQty, rejected);
    if (chain.length > 0) return chain[chain.length - 1].balance;
    return Math.max(0, cartonTotal - asNum(okQty) - asNum(rejected));
  };

  /** Bottle-based Packing Conversion chain: parent leg, manual splits, auto legs. */
  interface PackingChainLeg {
    key: string;
    depth: number;
    split?: PackingSplitRow;
    state?: PackingAutoLegState;
    calc: PackingLegCalc;
  }
  interface PackingChain {
    sourceBottles: number;
    parentCalc: PackingLegCalc;
    manual: PackingChainLeg[];
    auto: PackingChainLeg[];
    leafBalance: number;
  }

  const defaultPackingAutoState = (
    parent: PackingConversionRow,
    previousSize: string,
    previousType: string
  ): PackingAutoLegState => ({
    date: todayIsoDate(),
    repackSize: previousSize || parent.repackSize || '',
    repackType: previousType || parent.repackType || '',
    repackCartons: '',
    rejected: '',
    remark: '',
  });

  const computePackingChain = useCallback((parent: PackingConversionRow): PackingChain => {
    const sourceBottles = Math.max(0, asNum(parent.packSize)) * Math.max(0, asNum(parent.cartons));
    const parentCalc = calcPackingLeg(
      sourceBottles,
      parent.repackSize,
      parent.packSize,
      parent.repackCartons,
      parent.rejected
    );
    const splits = packingSplitRows[parent.id] ?? [];
    let opening = parentCalc.balanceBottles;
    let previousSize = parent.repackSize;
    let previousType = parent.repackType;
    const manual: PackingChainLeg[] = splits.map((split, index) => {
      const calc = calcPackingLeg(
        opening,
        split.repackSize,
        parent.packSize,
        split.repackCartons,
        split.rejected
      );
      opening = calc.balanceBottles;
      if (split.repackSize) previousSize = split.repackSize;
      if (split.repackType) previousType = split.repackType;
      return { key: split.id, depth: index + 1, split, calc };
    });
    const lastProgress = manual.length > 0
      ? manual[manual.length - 1].calc.repackedBottles + manual[manual.length - 1].calc.rejectedBottles
      : parentCalc.repackedBottles + parentCalc.rejectedBottles;
    const auto: PackingChainLeg[] = [];
    let depth = 0;
    let continueAuto = lastProgress > 0 && opening > 0;
    while (continueAuto && opening > 0) {
      depth += 1;
      const key = `${parent.id}#${depth}`;
      const state = packingAutoById[key] ?? defaultPackingAutoState(parent, previousSize, previousType);
      const calc = calcPackingLeg(
        opening,
        state.repackSize,
        parent.packSize,
        state.repackCartons,
        state.rejected
      );
      auto.push({ key, depth, state, calc });
      const progress = calc.repackedBottles + calc.rejectedBottles;
      opening = calc.balanceBottles;
      continueAuto = progress > 0 && opening > 0;
      if (state.repackSize) previousSize = state.repackSize;
      if (state.repackType) previousType = state.repackType;
    }
    const leafBalance = auto.length > 0
      ? auto[auto.length - 1].calc.balanceBottles
      : manual.length > 0
        ? manual[manual.length - 1].calc.balanceBottles
        : parentCalc.balanceBottles;
    return { sourceBottles, parentCalc, manual, auto, leafBalance };
  }, [packingAutoById, packingSplitRows]);

  const packingChainByRowId = useMemo(() => {
    const map = new Map<string, { row: PackingConversionRow; chain: PackingChain }>();
    for (const row of packingConversionRows) {
      map.set(row.id, { row, chain: computePackingChain(row) });
    }
    return map;
  }, [computePackingChain, packingConversionRows]);

  const buildPackingChain = useCallback((parent: PackingConversionRow): PackingChain => {
    const cached = packingChainByRowId.get(parent.id);
    if (cached && cached.row === parent) return cached.chain;
    return computePackingChain(parent);
  }, [computePackingChain, packingChainByRowId]);

  const packingLimitToast = (opening: number) => {
    toast.error(
      `Repacked + rejected bottles cannot exceed ${opening} bottle(s).`,
      { id: 'resorting-packing-limit' }
    );
  };

  const clearPackingAutoForParent = (parentId: string) => {
    setPackingAutoById((prev) => {
      const prefix = `${parentId}#`;
      if (!Object.keys(prev).some((key) => key.startsWith(prefix))) return prev;
      const next = { ...prev };
      for (const key of Object.keys(next)) {
        if (key.startsWith(prefix)) delete next[key];
      }
      return next;
    });
  };

  const addPackingSplit = (parent: PackingConversionRow) => {
    clearPackingAutoForParent(parent.id);
    setPackingSplitRows((prev) => {
      const list = prev[parent.id] ?? [];
      const last = list[list.length - 1];
      const split: PackingSplitRow = {
        id: logId('rpk-split'),
        parentId: parent.id,
        date: todayIsoDate(),
        repackSize: last?.repackSize ?? parent.repackSize ?? '',
        repackType: last?.repackType ?? parent.repackType ?? '',
        repackCartons: '',
        rejected: '',
        remark: '',
      };
      return { ...prev, [parent.id]: [...list, split] };
    });
  };

  const removePackingSplit = (parentId: string, splitId?: string) => {
    clearPackingAutoForParent(parentId);
    setPackingSplitRows((prev) => {
      const list = prev[parentId] ?? [];
      if (list.length === 0) return prev;
      const nextList = splitId ? list.filter((split) => split.id !== splitId) : list.slice(0, -1);
      const next = { ...prev };
      if (nextList.length === 0) delete next[parentId];
      else next[parentId] = nextList;
      return next;
    });
  };

  const updatePackingConversionRow = (id: string, patch: Partial<PackingConversionRow>) => {
    const current = packingConversionRows.find((r) => r.id === id);
    if (!current) return;
    let next = { ...current, ...patch };
    if (patch.bottleName !== undefined) next = applyBottleOption(next, next.bottleName);
    if (patch.batchId !== undefined) next = applyBatchMatch(next);
    next.bottles = autoBottlesFor(next.packSize, next.cartons);
    const chain = buildPackingChain(current);
    const editsConsumption = patch.repackSize !== undefined
      || patch.repackCartons !== undefined
      || patch.rejected !== undefined;
    if (editsConsumption) {
      const calc = calcPackingLeg(
        chain.parentCalc.openingBottles,
        next.repackSize,
        next.packSize,
        next.repackCartons,
        next.rejected
      );
      if (calc.over) {
        packingLimitToast(chain.parentCalc.openingBottles);
        return;
      }
    }
    // Source changes shrink the opening; keep the stored parent leg inside it.
    const recalculated = calcPackingLeg(
      Math.max(0, asNum(next.packSize)) * Math.max(0, asNum(next.cartons)),
      next.repackSize,
      next.packSize,
      next.repackCartons,
      next.rejected
    );
    if (recalculated.over && !editsConsumption) {
      packingLimitToast(recalculated.openingBottles);
    }
    next = {
      ...next,
      repackCartons: String(recalculated.repackCartons),
      rejected: String(recalculated.rejectedBottles),
      okQty: String(recalculated.okBottles),
      balance: String(recalculated.balanceBottles),
    };
    setPackingConversionRows((prev) => prev.map((r) => (r.id === id ? next : r)));
  };

  const updatePackingSplit = (parentId: string, splitId: string, patch: Partial<PackingSplitRow>) => {
    const parent = packingConversionRows.find((r) => r.id === parentId);
    if (!parent) return;
    const current = (packingSplitRows[parentId] ?? []).find((split) => split.id === splitId);
    if (!current) return;
    const next = { ...current, ...patch };
    const chain = buildPackingChain(parent);
    const index = chain.manual.findIndex((leg) => leg.split?.id === splitId);
    const opening = index <= 0
      ? chain.parentCalc.balanceBottles
      : chain.manual[index - 1].calc.balanceBottles;
    const editsConsumption = patch.repackSize !== undefined
      || patch.repackCartons !== undefined
      || patch.rejected !== undefined;
    if (editsConsumption) {
      const calc = calcPackingLeg(
        opening,
        next.repackSize,
        parent.packSize,
        next.repackCartons,
        next.rejected
      );
      if (calc.over) {
        packingLimitToast(opening);
        return;
      }
    }
    setPackingSplitRows((prev) => ({
      ...prev,
      [parentId]: (prev[parentId] ?? []).map((split) => (split.id === splitId ? next : split)),
    }));
  };

  const updatePackingAuto = (key: string, patch: Partial<PackingAutoLegState>) => {
    const parentId = key.split('#')[0];
    const parent = packingConversionRows.find((r) => r.id === parentId);
    if (!parent) return;
    const chain = buildPackingChain(parent);
    const leg = chain.auto.find((item) => item.key === key);
    if (!leg) return;
    const current = packingAutoById[key] ?? leg.state ?? defaultPackingAutoState(parent, parent.repackSize, parent.repackType);
    const next = { ...current, ...patch };
    const editsConsumption = patch.repackSize !== undefined
      || patch.repackCartons !== undefined
      || patch.rejected !== undefined;
    if (editsConsumption) {
      const calc = calcPackingLeg(
        leg.calc.openingBottles,
        next.repackSize,
        parent.packSize,
        next.repackCartons,
        next.rejected
      );
      if (calc.over) {
        packingLimitToast(leg.calc.openingBottles);
        return;
      }
    }
    setPackingAutoById((prev) => ({ ...prev, [key]: next }));
  };

  const updatePdiRow = (id: string, patch: Partial<PdiRow>) => {
    const current = pdiRows.find((r) => r.id === id);
    if (!current) return;
    let next = { ...current, ...patch };
    if (patch.bottleName !== undefined) next = applyBottleOption(next, next.bottleName);
    if (patch.batchId !== undefined) next = applyBatchMatch(next);
    next = applyInputRowCalculations(next, next.cartons);
    setPdiRows((prev) => prev.map((r) => (r.id === id ? next : r)));
    syncInputContinuationsForParent(id, next.cartons, next.okQty, next.rejected);
  };
  const updateRepackingRow = (id: string, patch: Partial<RepackingRow>) => {
    const current = repackingRows.find((r) => r.id === id);
    if (!current) return;
    let next = { ...current, ...patch };
    if (patch.bottleName !== undefined) next = applyBottleOption(next, next.bottleName);
    if (patch.batchId !== undefined) next = applyBatchMatch(next);
    next = applyInputRowCalculations(next, next.cartons);
    setRepackingRows((prev) => prev.map((r) => (r.id === id ? next : r)));
    syncInputContinuationsForParent(id, next.cartons, next.okQty, next.rejected);
  };
  const updateRfcRow = (id: string, patch: Partial<RfcRow>) => {
    const current = rfcRows.find((r) => r.id === id);
    if (!current) return;
    let next = { ...current, ...patch };
    if (patch.bottleName !== undefined) next = applyBottleOption(next, next.bottleName);
    if (patch.batchId !== undefined) next = applyBatchMatch(next);
    next = applyInputRowCalculations(next, next.cartons);
    setRfcRows((prev) => prev.map((r) => (r.id === id ? next : r)));
    syncInputContinuationsForParent(id, next.cartons, next.okQty, next.rejected);
  };

  /**
   * Guard the OK Qty / Rejected inputs before they reach state. The update
   * helpers also clamp on carton changes, but this gives immediate feedback
   * when the user tries to exceed the available cartons.
   */
  const commitCartonField = (
    field: 'okQty' | 'rejected',
    value: string,
    otherValue: string,
    cartonTotal: string,
    apply: (patch: { okQty?: string; rejected?: string }) => void
  ) => {
    if (
      cartonTotal.trim() !== ''
      && asNum(value) + asNum(otherValue) > asNum(cartonTotal)
    ) {
      toast.error(
        `OK Qty + Rejected cannot exceed ${asNum(cartonTotal)} carton(s).`,
        { id: 'resorting-carton-limit' }
      );
      return;
    }
    apply(field === 'okQty' ? { okQty: value } : { rejected: value });
  };

  /** Clean baseline for one input sheet, including its continuation rows. */
  const inputBaselineFor = <T,>(kind: InputSheetKind, rows: T[]): InputSheetBaseline =>
    kind === 'packingConversion'
      ? { rows: JSON.stringify(rows), continuation: '', extras: packingExtrasSnapshot() }
      : { rows: JSON.stringify(rows), continuation: continuationSnapshot(inputContinuationById, kind) };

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
  const detailRowsByKind = useMemo(() => {
    const sqc: ResortingDetailRow[] = [];
    for (const groups of sqcGroupsByMachine.values()) {
      for (const group of groups) sqc.push(detailRowFromSqcGroup(group));
    }
    const qc = qcGroups.map(detailRowFromQcGroup);
    const numbering: ResortingDetailRow[] = [];
    for (const groups of numberingGroupsByMachine.values()) {
      for (const group of groups) numbering.push(detailRowFromNumberingGroup(group));
    }
    return {
      sqc: dedupeReportRows(sqc),
      qc: dedupeReportRows(qc),
      numbering: dedupeReportRows(numbering),
    };
  }, [sqcGroupsByMachine, qcGroups, numberingGroupsByMachine]);

  const allDetailRows = useMemo(
    () => [...detailRowsByKind.sqc, ...detailRowsByKind.qc, ...detailRowsByKind.numbering],
    [detailRowsByKind]
  );

  /** Reconcile 9-part sourceKey rows with legacy 8-part saved logs without clobbering exact 9-part rows. */
  const effectiveSavedResortingLogs = useMemo(
    () => reconcileResortingRecords(savedResortingLogs, allDetailRows),
    [savedResortingLogs, allDetailRows]
  );

  /** Pre-indexed lookups for persisted resorting logs (O(1) per row). */
  const savedLogsIndex = useMemo(() => {
    const byKindKey = new Map<string, Map<number, ResortingLogRecord>>();
    const byKindUiId: Record<ResortingKind, Map<string, ResortingLogRecord>> = {
      sqc: new Map(),
      qc: new Map(),
      numbering: new Map(),
    };
    const depthKeys = new Set<string>();
    for (const rec of effectiveSavedResortingLogs) {
      const kindKey = `${rec.kind}|${rec.source_key}`;
      let depthMap = byKindKey.get(kindKey);
      if (!depthMap) {
        depthMap = new Map<number, ResortingLogRecord>();
        byKindKey.set(kindKey, depthMap);
      }
      depthMap.set(rec.depth, rec);
      const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
      byKindUiId[rec.kind].set(uiId, rec);
      depthKeys.add(`${kindKey}|${rec.depth}`);
    }
    return { byKindKey, byKindUiId, depthKeys };
  }, [effectiveSavedResortingLogs]);

  const savedDepthKeys = savedLogsIndex.depthKeys;

  // Category lookup comes from the DB master so inline Reason badges keep their
  // category colours; the separate breakdown legend is intentionally removed.
  const defectCategoryByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of defectGroups) {
      for (const name of group.items) map.set(name.toLowerCase(), group.group);
    }
    return map;
  }, [defectGroups]);

  // Backfill missing bottle names on clean input-sheet rows if useERP() bottles resolve after initial load.
  useEffect(() => {
    if (!allDataLoaded || bottleLookup.size === 0) return;

    const patchCleanRows = <T extends { id: string; bottleName: string }>(
      kind: InputSheetKind,
      setRows: React.Dispatch<React.SetStateAction<T[]>>
    ) => {
      const patchedRows = new Map<string, Record<string, unknown>>();
      setRows((prev) => {
        let changed = false;
        const next = prev.map((row) => {
          if (row.bottleName.trim() !== '') return row;
          if (!shallowEqualRecord(inputRowBaselineMaps[kind].get(row.id), row as unknown as Record<string, unknown>)) return row;
          const bottleId = hydratedRowBottleIdsRef.current.get(row.id);
          if (bottleId === undefined) return row;
          const resolved = bottleLookup.get(String(bottleId));
          if (!resolved) return row;
          changed = true;
          const updated = { ...row, bottleName: resolved };
          patchedRows.set(row.id, updated as unknown as Record<string, unknown>);
          return updated;
        });
        return changed ? next : prev;
      });
      if (patchedRows.size > 0) {
        setInputBaselines((prev) => {
          try {
            const parsed: unknown = JSON.parse(prev[kind].rows);
            if (!Array.isArray(parsed)) return prev;
            let baselineChanged = false;
            const updatedRows = parsed.map((item) => {
              if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
                const patched = patchedRows.get((item as { id: string }).id);
                if (patched) {
                  baselineChanged = true;
                  return patched;
                }
              }
              return item;
            });
            return baselineChanged
              ? { ...prev, [kind]: { ...prev[kind], rows: JSON.stringify(updatedRows) } }
              : prev;
          } catch {
            return prev;
          }
        });
      }
    };

    patchCleanRows('pdi', setPdiRows);
    patchCleanRows('packingConversion', setPackingConversionRows);
    patchCleanRows('repacking', setRepackingRows);
    patchCleanRows('rfc', setRfcRows);
  }, [allDataLoaded, bottleLookup, inputRowBaselineMaps]);

  /**
   * Hydrate all resorting state from PostgreSQL after a fetch (mount / Refresh).
   * Later detail-row changes only ensure every merged row still has a working
   * batch, so in-flight edits are never thrown away.
   */
  useEffect(() => {
    if (loading || !allDataLoaded) return;

    const isFreshHydration = resortingHydrationToken !== hydratedTokenRef.current;
    const parentByKey = new Map<string, ResortingLogRecord>();
    for (const rec of effectiveSavedResortingLogs) {
      if (rec.depth === 0) parentByKey.set(`${rec.kind}|${rec.source_key}`, rec);
    }

    if (!isFreshHydration) {
      setResortingBatches((prev) => {
        const bySourceKey = new Map(prev.map((batch) => [`${batch.kind}|${batch.sourceKey}`, batch]));
        let changed = false;
        for (const detail of allDetailRows) {
          const key = `${detail.kind}|${detail.sourceKey}`;
          if (!bySourceKey.has(key)) {
            const saved = parentByKey.get(key);
            bySourceKey.set(key, makeDetailBatch(detail, saved?.ok_qty ?? 0, saved?.rejected ?? 0));
            changed = true;
          }
        }
        return changed ? [...bySourceKey.values()] : prev;
      });
      return;
    }
    hydratedTokenRef.current = resortingHydrationToken;

    const childProgress: Record<string, ChildProgressState> = {};
    const dates: Record<string, string> = {};
    for (const rec of effectiveSavedResortingLogs) {
      const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
      dates[uiId] = rec.resorting_date;
      if (rec.depth > 0) {
        childProgress[uiId] = { okQty: rec.ok_qty, rejected: rec.rejected };
      }
    }

    const selective = pendingSelectiveHydrationRef.current;
    pendingSelectiveHydrationRef.current = null;
    if (selective) {
      const { preserveKinds } = selective;
      setChildProgressById((prev) => {
        const next: Record<string, ChildProgressState> = {};
        for (const [key, value] of Object.entries(prev)) {
          const kind = kindFromUiId(key);
          if (kind && preserveKinds.has(kind)) next[key] = value;
        }
        for (const [key, value] of Object.entries(childProgress)) {
          const kind = kindFromUiId(key);
          if (!kind || !preserveKinds.has(kind)) next[key] = value;
        }
        return next;
      });
      setResortingDateByUiId((prev) => {
        const next: Record<string, string> = {};
        for (const [key, value] of Object.entries(prev)) {
          const kind = kindFromUiId(key);
          if (kind && preserveKinds.has(kind)) next[key] = value;
        }
        for (const [key, value] of Object.entries(dates)) {
          const kind = kindFromUiId(key);
          if (!kind || !preserveKinds.has(kind)) next[key] = value;
        }
        return next;
      });
      setResortingBatches((prev) => {
        const prevByKey = new Map(prev.map((batch) => [`${batch.kind}|${batch.sourceKey}`, batch]));
        return allDetailRows.map((detail) => {
          const key = `${detail.kind}|${detail.sourceKey}`;
          if (preserveKinds.has(detail.kind)) {
            const existing = prevByKey.get(key);
            if (existing) return existing;
          }
          const saved = parentByKey.get(key);
          return makeDetailBatch(detail, saved?.ok_qty ?? 0, saved?.rejected ?? 0);
        });
      });
      setHydratedReportToken(resortingHydrationToken);
      return;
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
    effectiveSavedResortingLogs,
    loading,
    resortingHydrationToken,
  ]);

  // Every sheet shows all machines; rows are narrowed by the filter bar.
  const allMachines = useMemo(() => [...MACHINE_NUMBERS] as MachineNo[], []);

  // Inline detail inputs and the resorting logs share the same saved batches.
  const reportBatchBySourceKey = useMemo(
    () => new Map(resortingBatches.map((batch) => [batch.sourceKey, batch])),
    [resortingBatches]
  );
  /** All progress values are pack counts, capped against the row's Packs. */
  const reportProgressFor = useCallback((sourceKey: string, holdPacks: number) => {
    const entry = reportBatchBySourceKey.get(sourceKey)?.entries[0];
    const okQty = Math.min(Math.max(0, entry?.okQty ?? 0), Math.max(0, holdPacks));
    const rejected = Math.min(
      Math.max(0, entry?.rejected ?? 0),
      Math.max(0, holdPacks - okQty)
    );
    return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
  }, [reportBatchBySourceKey]);

  /** Same pack-based clamp as the report rows, applied to continuation rows. */
  const childProgressFor = useCallback((uiId: string, holdPacks: number): ProgressSnapshot => {
    const saved = childProgressById[uiId];
    const okQty = Math.min(Math.max(0, saved?.okQty ?? 0), Math.max(0, holdPacks));
    const rejected = Math.min(
      Math.max(0, saved?.rejected ?? 0),
      Math.max(0, holdPacks - okQty)
    );
    return { okQty, rejected, balance: Math.max(0, holdPacks - okQty - rejected) };
  }, [childProgressById]);

  /** Precomputed saved final leaf balance per detail row (O(1) status checks). */
  const savedFinalBalanceByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of allDetailRows) {
      const kindKey = `${row.kind}|${row.sourceKey}`;
      if (row.packs <= 0) {
        map.set(kindKey, 0);
        continue;
      }
      const byDepth = savedLogsIndex.byKindKey.get(kindKey);
      const parent = byDepth?.get(0);
      if (!parent) {
        map.set(kindKey, row.packs);
        continue;
      }
      let balance = Math.max(0, parent.opening_packs - parent.ok_qty - parent.rejected);
      let progress = parent.ok_qty + parent.rejected;
      let depth = 0;
      while (balance > 0 && progress > 0) {
        depth += 1;
        const child = byDepth?.get(depth);
        if (!child) break;
        balance = Math.max(0, child.opening_packs - child.ok_qty - child.rejected);
        progress = child.ok_qty + child.rejected;
      }
      map.set(kindKey, balance);
    }
    return map;
  }, [allDetailRows, savedLogsIndex]);

  const savedFinalBalanceFor = useCallback(
    (row: ResortingDetailRow): number =>
      savedFinalBalanceByKey.get(`${row.kind}|${row.sourceKey}`) ?? row.packs,
    [savedFinalBalanceByKey]
  );

  /**
   * UI ids in each report sheet whose resorting date or progress differs from
   * the last saved log. Computed in a single pass across all three kinds.
   */
  const reportEditedUiIdsByKind = useMemo(() => {
    const byKind: Record<ResortingKind, Set<string>> = {
      sqc: new Set(),
      qc: new Set(),
      numbering: new Set(),
    };
    if (loading || !allDataLoaded || hydratedReportToken !== resortingHydrationToken) {
      return byKind;
    }
    for (const [uiId, date] of Object.entries(resortingDateByUiId)) {
      const kind = kindFromUiId(uiId);
      if (!kind) continue;
      const saved = savedLogsIndex.byKindUiId[kind].get(uiId);
      if (!saved || (saved.resorting_date || '') !== date) byKind[kind].add(uiId);
    }
    for (const kind of ['sqc', 'qc', 'numbering'] as const) {
      for (const [uiId, rec] of savedLogsIndex.byKindUiId[kind]) {
        if (rec.resorting_date && !(uiId in resortingDateByUiId)) byKind[kind].add(uiId);
        if (rec.depth > 0 && !childProgressById[uiId] && (rec.ok_qty !== 0 || rec.rejected !== 0)) {
          byKind[kind].add(uiId);
        }
      }
    }
    for (const batch of resortingBatches) {
      const entry = batch.entries[0];
      const saved = savedLogsIndex.byKindUiId[batch.kind].get(batch.sourceKey);
      const okQty = entry?.okQty ?? 0;
      const rejected = entry?.rejected ?? 0;
      if (!saved) {
        if (okQty !== 0 || rejected !== 0) byKind[batch.kind].add(batch.sourceKey);
        continue;
      }
      if (okQty !== saved.ok_qty || rejected !== saved.rejected) {
        byKind[batch.kind].add(batch.sourceKey);
      }
    }
    for (const [uiId, progress] of Object.entries(childProgressById)) {
      const kind = kindFromUiId(uiId);
      if (!kind) continue;
      const saved = savedLogsIndex.byKindUiId[kind].get(uiId);
      if (!saved || saved.ok_qty !== progress.okQty || saved.rejected !== progress.rejected) {
        byKind[kind].add(uiId);
      }
    }
    return byKind;
  }, [
    allDataLoaded,
    childProgressById,
    hydratedReportToken,
    loading,
    resortingBatches,
    resortingDateByUiId,
    resortingHydrationToken,
    savedLogsIndex,
  ]);
  const reportKindsWithChanges = useMemo(() => {
    const next = new Set<ResortingKind>();
    for (const kind of ['sqc', 'qc', 'numbering'] as const) {
      if (reportEditedUiIdsByKind[kind].size > 0) next.add(kind);
    }
    return next;
  }, [reportEditedUiIdsByKind]);
  dirtyResortingKindsRef.current = new Set<ResortingKind>([...dirtyKinds, ...reportKindsWithChanges]);
  /** Flat set consumed by the shared detail tables to tint edited rows. */
  const reportEditedUiIds = useMemo(() => {
    const next = new Set<string>();
    for (const kind of ['sqc', 'qc', 'numbering'] as const) {
      for (const uiId of reportEditedUiIdsByKind[kind]) next.add(uiId);
    }
    return next;
  }, [reportEditedUiIdsByKind]);
  /** Report-sheet edits and input-sheet edits share the one amber warning. */
  const hasUnsavedChanges = reportKindsWithChanges.size > 0 || dirtyInputKinds.size > 0;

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
    const totals: KindTotals = { cartons: 0, bottles: 0, qty: 0, ok: 0, rejected: 0, balance: 0, balanceQty: 0 };

    for (const base of baseRows) {
      const parentProgress = reportProgressFor(base.sourceKey, base.packs);
      rows.push({
        ...base,
        uiId: base.sourceKey,
        baseSourceKey: base.sourceKey,
        isChild: false,
        depth: 0,
      });
      totals.cartons += Math.max(0, base.packs);
      totals.bottles += base.pcsPerPack > 0 && base.packs > 0 ? base.pcsPerPack * base.packs : 0;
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
      totals.balanceQty += balance * base.pcsPerPack;
    }
    return { rows, totals };
  };

  const reportRowValue = (row: ResortingDetailRow, label: string): string => {
    switch (label) {
      case 'MC No': return String(row.machineNo);
      case 'Bottle Name': return row.bottleName;
      case 'Date': return formatEntryDate(row.productionDate);
      case 'Shift': return row.shift ? (ROMAN_SHIFT[row.shift] || String(row.shift)) : '';
      case 'Lot': return asText(row.lotNo);
      case 'Pack Size': return row.pcsPerPack > 0 ? String(row.pcsPerPack) : '';
      case 'Pack Type': return row.packType;
      case 'Cartons': return row.packs > 0 ? String(row.packs) : '';
      case 'Bottles': return row.pcsPerPack > 0 && row.packs > 0 ? String(row.pcsPerPack * row.packs) : '';
      case 'Defects': return row.reason;
      case 'Mould': return row.cav;
      case 'Section': return row.section;
      case 'Resorting Date': {
        const iso = resortingDateByUiId[row.sourceKey] || row.productionDate;
        return iso ? formatEntryDate(iso) : '';
      }
      default: return '';
    }
  };

  const inputRowValue = (kind: Exclude<CategoryKind, ResortingKind>, row: Record<string, unknown>, label: string): string => {
    const text = (value: unknown) => (value === undefined || value === null ? '' : String(value));
    const date = (value: unknown) => {
      const iso = text(value);
      return iso ? formatEntryDate(iso) : '';
    };
    switch (label) {
      case 'Date': return date(row.date);
      case 'Batch ID': return text(row.batchId);
      case 'Bottle Name': return text(row.bottleName);
      case 'Pack Size': return text(row.packSize);
      case 'Pack Type': return text(row.packType);
      case 'Cartons': return text(row.cartons);
      case 'Bottles': return text(row.bottles);
      case 'Defects': return text(row.defect);
      case 'Resorting Date': return date(row.resortingDate);
      case 'OK Qty (Cartons)':
      case 'OK Qty (Bottles)':
      case 'OK Qty': return text(row.okQty);
      case 'Rejected (Cartons)':
      case 'Rejected (Bottles)':
      case 'Rejected': return text(row.rejected);
      case 'Balance (Cartons)':
      case 'Balance (Bottles)':
      case 'Balance': return text(row.balance);
      case 'Balance Qty':
        return kind === 'packingConversion'
          ? text(row.balance)
          : autoCartonBalanceQty(text(row.packSize), text(row.balance));
      case 'Remarks': return text(row.remarks);
      case 'Remark': return text(row.remark);
      case 'Repack Size': return text(row.repackSize);
      case 'Repack Type': return text(row.repackType);
      case 'Repack Cartons': return text(row.repackCartons);
      default: return '';
    }
  };

  const rowFilterValue = (kind: CategoryKind, row: unknown, label: string): string =>
    isResortingKind(kind)
      ? reportRowValue(row as ResortingDetailRow, label)
      : inputRowValue(kind, row as Record<string, unknown>, label);

  /**
   * Case-insensitive toolbar search across every visible column of the active
   * tab, plus the Job ID shown beside the Bottle Name on the report sheets.
   */
  const matchesRowSearch = (kind: CategoryKind, row: unknown): boolean => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    if (isResortingKind(kind)) {
      const reportRow = row as ResortingDetailRow;
      const progress = reportProgressFor(reportRow.sourceKey, reportRow.packs);
      const values = [
        ...['MC No', 'Bottle Name', 'Date', 'Shift', 'Lot', 'Pack Size', 'Pack Type', 'Cartons', 'Bottles', 'Defects', 'Mould', 'Section', 'Resorting Date']
          .map((label) => reportRowValue(reportRow, label)),
        jobIdForDisplay(reportRow),
        reportRow.notes,
        String(progress.okQty),
        String(progress.rejected),
        String(progress.balance),
        reportRow.pcsPerPack > 0 ? String(progress.balance * reportRow.pcsPerPack) : '',
      ];
      return values.some((value) => asText(value).toLowerCase().includes(q));
    }
    const inputRow = row as Record<string, unknown>;
    return [
      'Date', 'Batch ID', 'Bottle Name', 'Pack Size', 'Pack Type', 'Cartons', 'Bottles',
      'Defects', 'Resorting Date', 'OK Qty', 'Rejected', 'Balance', 'Balance Qty', 'Remarks', 'Remark',
      'Repack Size', 'Repack Type', 'Repack Cartons',
    ].some((label) => inputRowValue(kind, inputRow, label).toLowerCase().includes(q));
  };

  /** ISO record date (not resorting date) used by the All Data date range. */
  const rowRecordDateIso = (kind: CategoryKind, row: unknown): string =>
    isResortingKind(kind)
      ? (row as ResortingDetailRow).productionDate
      : String((row as Record<string, unknown>).date ?? '');

  /** AND across header fields, OR within each multi-select field. */
  const matchesAllHeaderFilters = (kind: CategoryKind, row: unknown): boolean => {
    const filters = allDataFilters;
    if (filters.mcNos.length > 0 && !filters.mcNos.includes(rowFilterValue(kind, row, 'MC No'))) return false;
    if (filters.shifts.length > 0 && !filters.shifts.includes(rowFilterValue(kind, row, 'Shift'))) return false;
    const bottleQuery = filters.bottleName.trim().toLowerCase();
    if (bottleQuery && !rowFilterValue(kind, row, 'Bottle Name').toLowerCase().includes(bottleQuery)) return false;
    if (filters.defects.length > 0) {
      const rowDefects = rowFilterValue(kind, row, 'Defects')
        .split(',')
        .map((defect) => defect.trim())
        .filter(Boolean);
      if (!filters.defects.some((defect) => rowDefects.includes(defect))) return false;
    }
    const mouldQuery = filters.mould.trim().toLowerCase();
    if (mouldQuery && !rowFilterValue(kind, row, 'Mould').toLowerCase().includes(mouldQuery)) return false;
    const sectionQuery = filters.section.trim().toLowerCase();
    if (sectionQuery && !rowFilterValue(kind, row, 'Section').toLowerCase().includes(sectionQuery)) return false;
    if ((filters.fromDate || filters.toDate)
      && !matchesDateRange(rowRecordDateIso(kind, row), filters.fromDate, filters.toDate)) return false;
    return true;
  };

  /** Column model of the active tab, used to hide absent header filters. */
  const allDataColumns: DetailColumn[] =
    selectedLog.kind === 'numbering'
      ? NUMBERING_TABLE_COLUMNS
      : selectedLog.kind === 'sqc' || selectedLog.kind === 'qc'
        ? DETAIL_TABLE_COLUMNS
        : selectedLog.kind === 'pdi'
          ? PDI_TABLE_COLUMNS
          : selectedLog.kind === 'packingConversion'
            ? PACKING_CONVERSION_TABLE_COLUMNS
            : selectedLog.kind === 'repacking'
              ? REPACKING_TABLE_COLUMNS
              : RFC_TABLE_COLUMNS;
  const allDataHasColumn = (label: string): boolean =>
    allDataColumns.some((column) => column.label === label);

  /** MC No / Shift options come from the active tab's combined rows. */
  const allDataFilterOptions = useMemo(() => {
    const kind = selectedLog.kind;
    if (kind === 'report') {
      return { mcNos: [], shifts: [] };
    }
    const source: unknown[] = isResortingKind(kind)
      ? detailRowsByKind[kind]
      : kind === 'pdi'
        ? dedupeById(pdiRows)
        : kind === 'packingConversion'
          ? dedupeById(packingConversionRows)
          : kind === 'repacking'
            ? dedupeById(repackingRows)
            : dedupeById(rfcRows);
    const mcNos = new Set<string>();
    const shifts = new Set<string>();
    for (const row of source) {
      const mcNo = rowFilterValue(kind, row, 'MC No');
      if (mcNo) mcNos.add(mcNo);
      const shift = rowFilterValue(kind, row, 'Shift');
      if (shift) shifts.add(shift);
    }
    return {
      mcNos: [...mcNos].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      shifts: [...shifts].sort((a, b) => a.localeCompare(b)),
    };
  }, [selectedLog.kind, detailRowsByKind, pdiRows, packingConversionRows, repackingRows, rfcRows]);

  const filterReportRows = (kind: ResortingKind): ResortingDetailRow[] => {
    const filtered = detailRowsByKind[kind].filter((row) =>
      statusFilter === 'all'
        ? matchesAllHeaderFilters(kind, row)
        : (statusFilter !== 'completed' || reportMatchesResortingRange(row)) &&
          matchesStatus(savedFinalBalanceFor(row), statusFilter) &&
          matchesRowSearch(kind, row)
    );
    return statusFilter === 'all' || statusFilter === 'completed'
      ? filtered.sort(compareAllDataReportRows)
      : filtered;
  };

  /** Excel exports the same merged detail rows as the sheet, status-filtered.
   *  Pending/Completed is based on the last saved state so rows stay visible in
   *  Pending while being edited, and move only after Save persists them. */
  const hasSearchQuery = searchQuery.trim() !== '';
  const sqcReportRows = useMemo(
    () => (selectedLog.kind === 'sqc' ? filterReportRows('sqc') : []),
    [selectedLog.kind, detailRowsByKind, savedFinalBalanceFor, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, allDataFilters, searchQuery, hasSearchQuery ? resortingBatches : null]
  );
  const qcReportRows = useMemo(
    () => (selectedLog.kind === 'qc' ? filterReportRows('qc') : []),
    [selectedLog.kind, detailRowsByKind, savedFinalBalanceFor, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, allDataFilters, searchQuery, hasSearchQuery ? resortingBatches : null]
  );
  const numberingReportRows = useMemo(
    () => (selectedLog.kind === 'numbering' ? filterReportRows('numbering') : []),
    [selectedLog.kind, detailRowsByKind, savedFinalBalanceFor, statusFilter, fromDate, toDate, resortingDateByUiId, resortingSessionDatesBySourceKey, allDataFilters, searchQuery, hasSearchQuery ? resortingBatches : null]
  );

  // ── All Data / Completed pagination (50 parent entries per page) ────────
  // Input sheets are flat, but they must follow the same completed date range
  // and 50-row page limit as the report sheets.
  const hasInputProgress = (row: { id: string; cartons: string; okQty: string; rejected: string }): boolean => {
    if (asNum(row.okQty) > 0 || asNum(row.rejected) > 0) return true;
    return buildInputContinuationChain(row.id, asNum(row.cartons), row.okQty, row.rejected).some(
      (child) => isPersistedInputRow(child) || child.okQty > 0 || child.rejected > 0
    );
  };

  const inputMatchesCompletedDateRange = (
    row: { id: string; cartons: string; okQty: string; rejected: string; resortingDate: string }
  ): boolean => {
    if (matchesDateRange(row.resortingDate, fromDate, toDate)) return true;
    const chain = buildInputContinuationChain(row.id, asNum(row.cartons), row.okQty, row.rejected);
    return chain.some(
      (child) =>
        (isPersistedInputRow(child) || child.okQty > 0 || child.rejected > 0 || child.remarks.trim() !== '') &&
        matchesDateRange(child.date, fromDate, toDate)
    );
  };

  const hasPackingConversionActivity = (row: PackingConversionRow): boolean => {
    const chain = buildPackingChain(row);
    if (chain.parentCalc.repackedBottles > 0 || chain.parentCalc.rejectedBottles > 0) return true;
    if (chain.manual.length > 0) return true;
    return chain.auto.some((leg) => leg.calc.repackedBottles > 0 || leg.calc.rejectedBottles > 0);
  };

  /** Remove a deleted parent row and its continuation/split state from a saved snapshot. */
  const stripBaselineRow = (
    baseline: InputSheetBaseline,
    kind: InputSheetKind,
    rowId: string
  ): InputSheetBaseline => {
    let rows = baseline.rows;
    try {
      const parsed: unknown = JSON.parse(baseline.rows);
      if (Array.isArray(parsed)) {
        rows = JSON.stringify(
          parsed.filter(
            (entry) => !(entry && typeof entry === 'object' && (entry as { id?: unknown }).id === rowId)
          )
        );
      }
    } catch {
      // A malformed snapshot is left untouched.
    }
    if (kind === 'packingConversion') {
      let extras = baseline.extras ?? '{}';
      try {
        const parsed = JSON.parse(extras) as {
          splits?: Record<string, PackingSplitRow[]>;
          auto?: Record<string, PackingAutoLegState>;
        };
        const splits = { ...(parsed.splits ?? {}) };
        delete splits[rowId];
        const auto: Record<string, PackingAutoLegState> = {};
        const prefix = `${rowId}#`;
        for (const [key, value] of Object.entries(parsed.auto ?? {})) {
          if (!key.startsWith(prefix)) auto[key] = value;
        }
        extras = JSON.stringify({ splits, auto });
      } catch {
        // A malformed snapshot is left untouched.
      }
      return { ...baseline, rows, extras };
    }
    let continuation = baseline.continuation;
    try {
      const parsed: unknown = JSON.parse(baseline.continuation);
      if (Array.isArray(parsed)) {
        const prefix = `${rowId}#`;
        continuation = JSON.stringify(
          parsed.filter(
            (entry) => !(Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].startsWith(prefix))
          )
        );
      }
    } catch {
      // A malformed snapshot is left untouched.
    }
    return { ...baseline, rows, continuation };
  };

  const handleDeleteInputRow = async (
    kind: 'pdi' | 'repacking' | 'rfc' | 'packingConversion',
    row: PdiRow | RepackingRow | RfcRow | PackingConversionRow
  ): Promise<void> => {
    if (!canEdit) return;
    if (isPersistedInputRow(row)) {
      try {
        if (kind === 'packingConversion') {
          await repackingRepository.deletePackingConversion(Number(row.dbId));
        } else {
          const entryId = 'entryId' in row ? row.entryId : undefined;
          if (kind === 'pdi') {
            if (entryId) await repackingRepository.deletePdiByEntryId(entryId);
            else await repackingRepository.deletePdiRecord(Number(row.dbId));
          } else if (kind === 'rfc') {
            if (entryId) await repackingRepository.deleteReturnedStockByEntryId(entryId);
            else await repackingRepository.deleteReturnedStock(Number(row.dbId));
          } else if (entryId) {
            await repackingRepository.deleteRepackingEntryByEntryId(entryId);
          } else {
            await repackingRepository.deleteRepackingEntry(String(row.dbId));
          }
        }
      } catch (err) {
        console.error('Failed to delete resorting row:', err);
        toast.error('Could not delete the row. Please try again.');
        return;
      }
    }

    const rowId = row.id;
    if (kind === 'pdi') {
      setPdiRows((prev) => prev.filter((r) => r.id !== rowId));
    } else if (kind === 'repacking') {
      setRepackingRows((prev) => prev.filter((r) => r.id !== rowId));
    } else if (kind === 'rfc') {
      setRfcRows((prev) => prev.filter((r) => r.id !== rowId));
    } else {
      setPackingConversionRows((prev) => prev.filter((r) => r.id !== rowId));
      setPackingSplitRows((prev) => {
        if (!(rowId in prev)) return prev;
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
      setPackingAutoById((prev) => {
        const prefix = `${rowId}#`;
        if (!Object.keys(prev).some((key) => key.startsWith(prefix))) return prev;
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          if (key.startsWith(prefix)) delete next[key];
        }
        return next;
      });
    }

    if (kind !== 'packingConversion') {
      const prefix = `${rowId}#`;
      setInputContinuationById((prev) => {
        if (!Object.keys(prev).some((key) => key.startsWith(prefix))) return prev;
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          if (key.startsWith(prefix)) delete next[key];
        }
        return next;
      });
      if (kind === 'pdi' || kind === 'rfc') {
        setActiveDefectCellKey((prev) => (prev === `${kind}:${rowId}` ? null : prev));
      }
    }

    setInputBaselines((prev) => ({
      ...prev,
      [kind]: stripBaselineRow(prev[kind], kind, rowId),
    }));
  };

  const matchesInputStatusAndRange = (
    kind: 'pdi' | 'repacking' | 'rfc',
    row: PdiRow | RepackingRow | RfcRow
  ): boolean => {
    if (statusFilter === 'all') {
      return isPersistedInputRow(row) && matchesAllHeaderFilters(kind, row);
    }
    if (statusFilter === 'completed') {
      return (
        isPersistedInputRow(row) &&
        row.status === 'completed' &&
        hasInputProgress(row) &&
        inputMatchesCompletedDateRange(row) &&
        matchesRowSearch(kind, row)
      );
    }
    return row.status === 'pending' && matchesRowSearch(kind, row);
  };

  const pdiVisibleRows = useMemo(() => {
    if (selectedLog.kind !== 'pdi') return [];
    const filtered = dedupeById(pdiRows).filter((r) => matchesInputStatusAndRange('pdi', r));
    return statusFilter === 'all' || statusFilter === 'completed'
      ? filtered.sort(compareAllDataInputRows)
      : filtered;
  }, [selectedLog.kind, pdiRows, statusFilter, allDataFilters, fromDate, toDate, searchQuery, inputContinuationChainByRowId]);

  const packingConversionVisibleRows = useMemo(() => {
    if (selectedLog.kind !== 'packingConversion') return [];
    const filtered = dedupeById(packingConversionRows).filter((r) => {
      if (statusFilter === 'all') {
        return isPersistedInputRow(r) && matchesAllHeaderFilters('packingConversion', r);
      }
      if (statusFilter === 'completed') {
        return (
          isPersistedInputRow(r) &&
          r.status === 'completed' &&
          hasPackingConversionActivity(r) &&
          matchesDateRange(r.date, fromDate, toDate) &&
          matchesRowSearch('packingConversion', r)
        );
      }
      return r.status === 'pending' && matchesRowSearch('packingConversion', r);
    });
    return statusFilter === 'all' || statusFilter === 'completed'
      ? filtered.sort(compareAllDataInputRows)
      : filtered;
  }, [selectedLog.kind, packingConversionRows, statusFilter, allDataFilters, fromDate, toDate, searchQuery, packingChainByRowId]);

  const repackingVisibleRows = useMemo(() => {
    if (selectedLog.kind !== 'repacking') return [];
    const filtered = dedupeById(repackingRows).filter((r) => matchesInputStatusAndRange('repacking', r));
    return statusFilter === 'all' || statusFilter === 'completed'
      ? filtered.sort(compareAllDataInputRows)
      : filtered;
  }, [selectedLog.kind, repackingRows, statusFilter, allDataFilters, fromDate, toDate, searchQuery, inputContinuationChainByRowId]);

  const rfcVisibleRows = useMemo(() => {
    if (selectedLog.kind !== 'rfc') return [];
    const filtered = dedupeById(rfcRows).filter((r) => matchesInputStatusAndRange('rfc', r));
    return statusFilter === 'all' || statusFilter === 'completed'
      ? filtered.sort(compareAllDataInputRows)
      : filtered;
  }, [selectedLog.kind, rfcRows, statusFilter, allDataFilters, fromDate, toDate, searchQuery, inputContinuationChainByRowId]);

  const reportData = useResortingReportsData({
    reportDate,
    reportMonth,
    reportSubTab,
    savedResortingLogs: effectiveSavedResortingLogs,
    sqcGroupsByMachine,
    qcGroups,
    numberingGroupsByMachine,
    pdiRows,
    inputContinuationById,
    buildInputContinuationChain,
    resortingBatches,
    resortingDateByUiId,
    childProgressById,
  });

  const rawTabCount = isResortingKind(selectedLog.kind)
    ? detailRowsByKind[selectedLog.kind].length
    : selectedLog.kind === 'pdi'
      ? dedupeById(pdiRows).filter(isPersistedInputRow).length
      : selectedLog.kind === 'packingConversion'
        ? dedupeById(packingConversionRows).filter(isPersistedInputRow).length
        : selectedLog.kind === 'repacking'
          ? dedupeById(repackingRows).filter(isPersistedInputRow).length
          : selectedLog.kind === 'rfc'
            ? dedupeById(rfcRows).filter(isPersistedInputRow).length
            : 0;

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
    statusFilter === 'completed' || statusFilter === 'all'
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
  // Memoized per active tab so typing in one sheet never rebuilds inactive sheets.
  const emptyView = useMemo<{ rows: DisplayDetailRow[]; totals: KindTotals }>(
    () => ({ rows: [], totals: { cartons: 0, bottles: 0, qty: 0, ok: 0, rejected: 0, balance: 0, balanceQty: 0 } }),
    []
  );
  const sqcView = useMemo(
    () => (selectedLog.kind === 'sqc' ? buildReportView(sqcDetailRows) : emptyView),
    [selectedLog.kind, sqcDetailRows, reportBatchBySourceKey, childProgressById, emptyView]
  );
  const qcView = useMemo(
    () => (selectedLog.kind === 'qc' ? buildReportView(qcDetailRows) : emptyView),
    [selectedLog.kind, qcDetailRows, reportBatchBySourceKey, childProgressById, emptyView]
  );
  const numberingView = useMemo(
    () => (selectedLog.kind === 'numbering' ? buildReportView(numberingDetailRows) : emptyView),
    [selectedLog.kind, numberingDetailRows, reportBatchBySourceKey, childProgressById, emptyView]
  );

  const computeCartonSheetPendingTotals = useCallback((
    rows: ReadonlyArray<{
      id: string;
      packSize: string;
      cartons: string;
      bottles: string;
      okQty: string;
      rejected: string;
      balance: string;
    }>
  ): Partial<Record<string, number>> => {
    let cartons = 0;
    let bottles = 0;
    let ok = 0;
    let rejected = 0;
    let balance = 0;
    let balanceQty = 0;
    for (const row of rows) {
      const rowCartons = asNum(row.cartons);
      const packSize = asNum(row.packSize);
      cartons += rowCartons;
      bottles += asNum(row.bottles);
      const chain = buildInputContinuationChain(row.id, rowCartons, row.okQty, row.rejected);
      let rowOk = asNum(row.okQty);
      let rowRej = asNum(row.rejected);
      for (const child of chain) {
        rowOk += child.okQty;
        rowRej += child.rejected;
      }
      const leafBalance = chain.length > 0 ? chain[chain.length - 1].balance : asNum(row.balance);
      ok += rowOk;
      rejected += rowRej;
      balance += leafBalance;
      balanceQty += packSize > 0 ? leafBalance * packSize : 0;
    }
    return {
      Cartons: cartons,
      Bottles: bottles,
      'OK Qty (Cartons)': ok,
      'Rejected (Cartons)': rejected,
      'Balance (Cartons)': balance,
      'Balance Qty': balanceQty,
    };
  }, [buildInputContinuationChain]);

  const pdiPendingTotals = useMemo<Partial<Record<string, number>>>(
    () => (selectedLog.kind === 'pdi' && statusFilter === 'pending' ? computeCartonSheetPendingTotals(pdiPageRows) : {}),
    [computeCartonSheetPendingTotals, pdiPageRows, selectedLog.kind, statusFilter]
  );
  const repackingPendingTotals = useMemo<Partial<Record<string, number>>>(
    () => (selectedLog.kind === 'repacking' && statusFilter === 'pending' ? computeCartonSheetPendingTotals(repackingPageRows) : {}),
    [computeCartonSheetPendingTotals, repackingPageRows, selectedLog.kind, statusFilter]
  );
  const rfcPendingTotals = useMemo<Partial<Record<string, number>>>(
    () => (selectedLog.kind === 'rfc' && statusFilter === 'pending' ? computeCartonSheetPendingTotals(rfcPageRows) : {}),
    [computeCartonSheetPendingTotals, rfcPageRows, selectedLog.kind, statusFilter]
  );
  const packingPendingTotals = useMemo<Partial<Record<string, number>>>(() => {
    if (selectedLog.kind !== 'packingConversion' || statusFilter !== 'pending') return {};
    let cartons = 0;
    let sourceBottles = 0;
    let repackCartons = 0;
    let okBottles = 0;
    let rejectedBottles = 0;
    let balanceBottles = 0;
    for (const row of packingConversionPageRows) {
      const chain = buildPackingChain(row);
      cartons += asNum(row.cartons);
      sourceBottles += chain.sourceBottles;
      repackCartons += chain.parentCalc.repackCartons;
      okBottles += chain.parentCalc.okBottles;
      rejectedBottles += chain.parentCalc.rejectedBottles;
      for (const leg of chain.manual) {
        repackCartons += leg.calc.repackCartons;
        okBottles += leg.calc.okBottles;
        rejectedBottles += leg.calc.rejectedBottles;
      }
      for (const leg of chain.auto) {
        repackCartons += leg.calc.repackCartons;
        okBottles += leg.calc.okBottles;
        rejectedBottles += leg.calc.rejectedBottles;
      }
      balanceBottles += chain.leafBalance;
    }
    return {
      Cartons: cartons,
      Bottles: sourceBottles,
      'Repack Cartons': repackCartons,
      'OK Qty (Bottles)': okBottles,
      'Rejected (Bottles)': rejectedBottles,
      'Balance (Bottles)': balanceBottles,
      'Balance Qty': balanceBottles,
    };
  }, [buildPackingChain, packingConversionPageRows, selectedLog.kind, statusFilter]);

  const displayProgressFor = useCallback((row: DisplayDetailRow, holdPacks: number): ProgressSnapshot =>
    row.isChild
      ? childProgressFor(row.uiId, holdPacks)
      : reportProgressFor(row.sourceKey, holdPacks),
  [childProgressFor, reportProgressFor]);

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
  const cascadeChildProgress = useCallback((sourceKey: string, fromDepth: number, openingPacks: number) => {
    const droppedDateUiIds: string[] = [];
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
          for (let deeper = depth; deeper <= maxDepth; deeper += 1) {
            const dropId = `${sourceKey}#${deeper}`;
            delete next[dropId];
            if (balance <= 0) droppedDateUiIds.push(dropId);
          }
          break;
        }
        next[uiId] = clamped;
        balance -= clamped.okQty + clamped.rejected;
      }
      return next;
    });
    if (droppedDateUiIds.length > 0) {
      setResortingDateByUiId((prev) => {
        if (!droppedDateUiIds.some((id) => id in prev)) return prev;
        const next = { ...prev };
        for (const id of droppedDateUiIds) delete next[id];
        return next;
      });
    }
  }, []);

  const updateReportProgress = useCallback((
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
    let exceeded = false;
    setResortingBatches((prev) => {
      const idx = prev.findIndex((item) => item.sourceKey === sourceKey);
      const existing = idx >= 0 ? prev[idx] : undefined;
      const current = existing?.entries[0];
      const nextOk = field === 'okQty' ? Math.max(0, asNum(value)) : current?.okQty ?? 0;
      const nextRejected = field === 'rejected' ? Math.max(0, asNum(value)) : current?.rejected ?? 0;
      if (nextOk + nextRejected > initialHold) {
        exceeded = true;
        return prev;
      }
      if (existing) {
        const next = [...prev];
        next[idx] = setBatchProgress(existing, initialHold, nextOk, nextRejected);
        return next;
      }
      const start = originDate || '';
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
    if (exceeded) {
      toast.error(`OK Qty + Rejected cannot exceed the pack count of ${initialHold}.`, { duration: 1800 });
    }
  }, [canEdit]);

  const childProgressRef = useRef(childProgressById);
  childProgressRef.current = childProgressById;
  const reportBatchMapRef = useRef(reportBatchBySourceKey);
  reportBatchMapRef.current = reportBatchBySourceKey;

  const handleDisplayProgressChange = useCallback((
    row: DisplayDetailRow,
    field: 'okQty' | 'rejected',
    value: string
  ) => {
    if (!canEdit) return;
    if (row.isChild) {
      const saved = childProgressRef.current[row.uiId];
      const okCur = Math.min(Math.max(0, saved?.okQty ?? 0), Math.max(0, row.packs));
      const rejCur = Math.min(Math.max(0, saved?.rejected ?? 0), Math.max(0, row.packs - okCur));
      const requestedOk = field === 'okQty' ? Math.max(0, asNum(value)) : okCur;
      const requestedRejected = field === 'rejected' ? Math.max(0, asNum(value)) : rejCur;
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
    const entry = reportBatchMapRef.current.get(row.sourceKey)?.entries[0];
    const okCur = Math.min(Math.max(0, entry?.okQty ?? 0), Math.max(0, row.packs));
    const rejCur = Math.min(Math.max(0, entry?.rejected ?? 0), Math.max(0, row.packs - okCur));
    const requestedOk = field === 'okQty' ? Math.max(0, asNum(value)) : okCur;
    const requestedRejected = field === 'rejected' ? Math.max(0, asNum(value)) : rejCur;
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
  }, [canEdit, cascadeChildProgress, updateReportProgress]);

  const openDateUiIdRef = useRef(openDateUiId);
  openDateUiIdRef.current = openDateUiId;
  const dateDraftRef = useRef(dateDraft);
  dateDraftRef.current = dateDraft;

  /** Opens (or closes) the frameless calendar seeded from the clicked date. */
  const toggleResortingDate = useCallback((uiId: string, seedIso: string) => {
    if (!canEdit) return;
    setDateDraft(draftFromIso(seedIso));
    setOpenDateUiId((prev) => (prev === uiId ? null : uiId));
  }, [canEdit]);

  const closeDatePicker = useCallback(() => setOpenDateUiId(null), []);

  const commitResortingDate = useCallback(() => {
    const activeUiId = openDateUiIdRef.current;
    const activeDraft = dateDraftRef.current;
    if (!canEdit || !activeUiId || !activeDraft) return;
    setResortingDateByUiId((prev) => ({
      ...prev,
      [activeUiId]: isoFromDraft(activeDraft),
    }));
    markKindDirty(kindFromUiId(activeUiId));
    setOpenDateUiId(null);
  }, [canEdit]);

  const pickResortingDate = useCallback((day: number) => {
    const activeUiId = openDateUiIdRef.current;
    const activeDraft = dateDraftRef.current;
    if (!canEdit || !activeUiId || !activeDraft) return;
    setResortingDateByUiId((prev) => ({
      ...prev,
      [activeUiId]: isoFromDraft({ ...activeDraft, day }),
    }));
    markKindDirty(kindFromUiId(activeUiId));
    setOpenDateUiId(null);
  }, [canEdit]);

  const clearResortingDate = useCallback((uiId: string) => {
    if (!canEdit) return;
    setResortingDateByUiId((prev) => {
      if (!(uiId in prev)) return prev;
      const next = { ...prev };
      delete next[uiId];
      return next;
    });
    markKindDirty(kindFromUiId(uiId));
    setOpenDateUiId((prev) => (prev === uiId ? null : prev));
  }, [canEdit]);

  const resortingDateFor = useCallback(
    (uiId: string) => resortingDateByUiId[uiId] || '',
    [resortingDateByUiId]
  );
  const datePickerOpenFor = useCallback(
    (uiId: string) => openDateUiId === uiId,
    [openDateUiId]
  );

  const datePickerProps = {
    resortingDateFor,
    datePickerOpenFor,
    onToggleDatePicker: toggleResortingDate,
    onClearResortingDate: clearResortingDate,
    dateDraft,
    onDateDraftChange: setDateDraft,
    onPickResortingDate: pickResortingDate,
    onCommitResortingDate: commitResortingDate,
    onCloseDatePicker: closeDatePicker,
  };

  /** Print CSS hides the toolbar and captions, leaving only the active grid. */
  const handlePrint = () => window.print();

  const handleRefresh = () => {
    setOpenDateUiId(null);
    setDirtyKinds(new Set());
    repackingRepository.invalidateRepackingCache('');
    setInputBaselines({
      pdi: inputBaselineFor('pdi', pdiRows),
      packingConversion: inputBaselineFor('packingConversion', packingConversionRows),
      repacking: inputBaselineFor('repacking', repackingRows),
      rfc: inputBaselineFor('rfc', rfcRows),
    });
    setRefreshKey((key) => key + 1);
  };

  /**
   * Every depth row of one sheet that is either already saved or actively
   * edited. Ignores Pending / Completed filtering so unsaved edits never drop.
   */
  const buildSaveItems = (kind: ResortingKind): ResortingLogSaveItem[] => {
    const view = buildReportView(detailRowsByKind[kind]);
    const editedIds = reportEditedUiIdsByKind[kind];
    const items: ResortingLogSaveItem[] = [];
    for (const row of view.rows) {
      const progress = row.isChild
        ? childProgressFor(row.uiId, row.packs)
        : reportProgressFor(row.sourceKey, row.packs);
      const hasSavedRow = savedDepthKeys.has(`${kind}|${row.baseSourceKey}|${row.depth}`);
      const hasDate = !!resortingDateByUiId[row.uiId];
      const hasProgress = progress.okQty > 0 || progress.rejected > 0;
      const isEdited = editedIds.has(row.uiId);
      if (!row.isChild && !hasSavedRow && !hasProgress && !hasDate && !isEdited) continue;
      const fallbackDate = row.isChild ? todayIsoDate() : row.productionDate;
      const resolvedDate =
        normalizeIsoDate(resortingDateByUiId[row.uiId])
        || normalizeIsoDate(fallbackDate)
        || todayIsoDate();
      items.push({
        source_key: row.baseSourceKey,
        depth: row.depth,
        resorting_date: resolvedDate,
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
    // All Data and QA-F-10 Report are read-only views; never persist from them.
    if (statusFilter === 'all' || selectedCategory === 'report') return;
    if (!showResortingReport) {
      const kind = selectedLog.kind;
      const completeChecked = <
        T extends { id: string; checked: boolean; status: 'pending' | 'completed'; okQty: string; rejected: string }
      >(
        rows: T[],
        cartonTotalOf: (row: T) => string
      ): { next: T[]; blocked: number } => {
        let blocked = 0;
        const next = rows.map((row) => {
          if (!row.checked) return row;
          const total = asNum(cartonTotalOf(row));
          if (inputLeafBalance(row.id, total, row.okQty, row.rejected) > 0) {
            blocked += 1;
            return row;
          }
          return { ...row, status: 'completed' as const, checked: false } as T;
        });
        return { next, blocked };
      };
      if (kind === 'packingConversion') {
        const isBlankPackingRow = (row: PackingConversionRow): boolean =>
          row.dbId === undefined &&
          !row.batchId.trim() &&
          !row.bottleName.trim() &&
          !row.packSize.trim() &&
          !row.packType.trim() &&
          !row.cartons.trim() &&
          !row.repackSize.trim() &&
          !row.repackType.trim() &&
          !row.repackCartons.trim() &&
          !row.rejected.trim() &&
          !row.remark.trim() &&
          (packingSplitRows[row.id]?.length ?? 0) === 0;

        const nextRows = [...packingConversionRows];
        const nextSplits: Record<string, PackingSplitRow[]> = { ...packingSplitRows };
        const nextAuto: Record<string, PackingAutoLegState> = { ...packingAutoById };
        const savedRecordByOldId = new Map<string, { row: PackingConversionRow; splits: PackingSplitRow[] }>();
        let blockedComplete = 0;

        setSaving(true);
        try {
          for (let idx = 0; idx < nextRows.length; idx += 1) {
            const row = nextRows[idx];
            if (isBlankPackingRow(row)) continue;
            const chain = buildPackingChain(row);
            const hasChildEdits = chain.manual.some((leg) => (leg.split ? packingSplitIsEdited(leg.split) : false))
              || chain.auto.some((leg) => packingAutoIsEdited(leg.key));
            const isDirty = inputRowIsEdited('packingConversion', row) || hasChildEdits || row.checked;
            if (!isDirty) continue;

            if (row.checked && chain.leafBalance > 0) {
              blockedComplete += 1;
              continue;
            }

            const bottleId = bottleIdByName.get(row.bottleName.trim().toLowerCase());
            if (!bottleId) {
              toast.error('Select a valid Bottle Name before saving Packing Conversion.', { id: 'packing-save-error' });
              return;
            }
            const batchId = row.batchId.trim();
            const packSize = asNum(row.packSize);
            const cartons = asNum(row.cartons);
            const packType = row.packType.trim();
            if (packSize <= 0 || cartons <= 0 || !packType) {
              toast.error('Pack Size (> 0), Pack Type, and Cartons (> 0) are required.', { id: 'packing-save-error' });
              return;
            }

            const legsPayload: PackingConversionLegPayload[] = [];
            const hasLeg1Data =
              row.leg1DbId !== undefined ||
              row.repackSize.trim() !== '' ||
              row.repackType.trim() !== '' ||
              chain.parentCalc.repackCartons > 0 ||
              chain.parentCalc.rejectedBottles > 0 ||
              row.remark.trim() !== '' ||
              chain.manual.length > 0;

            if (hasLeg1Data) {
              const leg1RepackType = row.repackType.trim() || packType;
              legsPayload.push({
                ...(row.leg1DbId !== undefined ? { id: row.leg1DbId } : {}),
                repack_size: packingEffectiveRepackSize(row.repackSize, row.packSize),
                repack_type: leg1RepackType,
                repack_cartons: chain.parentCalc.repackCartons,
                ok_bottles: chain.parentCalc.okBottles,
                rejected_bottles: chain.parentCalc.rejectedBottles,
                remark: row.remark.trim() || null,
              });
            }

            for (const leg of chain.manual) {
              const split = leg.split!;
              legsPayload.push({
                ...(split.dbLegId !== undefined ? { id: split.dbLegId } : {}),
                repack_size: packingEffectiveRepackSize(split.repackSize, row.packSize),
                repack_type: split.repackType.trim() || row.repackType.trim() || packType,
                repack_cartons: leg.calc.repackCartons,
                ok_bottles: leg.calc.okBottles,
                rejected_bottles: leg.calc.rejectedBottles,
                remark: split.remark.trim() || null,
              });
            }

            for (const leg of chain.auto) {
              const state = leg.state!;
              const isFilled =
                leg.calc.repackCartons > 0 ||
                leg.calc.rejectedBottles > 0 ||
                Boolean(state.remark.trim());
              if (!isFilled) continue;
              legsPayload.push({
                repack_size: packingEffectiveRepackSize(state.repackSize, row.packSize),
                repack_type: state.repackType.trim() || row.repackType.trim() || packType,
                repack_cartons: leg.calc.repackCartons,
                ok_bottles: leg.calc.okBottles,
                rejected_bottles: leg.calc.rejectedBottles,
                remark: state.remark.trim() || null,
              });
            }

            const targetStatus = row.checked ? 'completed' : row.status;
            const headerFields = {
              entry_date: row.date || todayIsoDate(),
              batch_id: batchId,
              bottle_id: bottleId,
              pack_size: packSize,
              pack_type: packType,
              cartons,
              status: targetStatus,
            };

            const savedRecord = row.dbId !== undefined
              ? await repackingRepository.updatePackingConversion(row.dbId, {
                  ...headerFields,
                  legs: legsPayload,
                })
              : await repackingRepository.createPackingConversion({
                  ...headerFields,
                  legs: legsPayload.map(({ id: _omit, ...rest }) => rest),
                });

            const mapped = packingRecordToUi(savedRecord, bottleLookup);
            const oldId = row.id;
            nextRows[idx] = mapped.row;
            delete nextSplits[oldId];
            if (mapped.splits.length > 0) {
              nextSplits[mapped.row.id] = mapped.splits;
            }
            for (const key of Object.keys(nextAuto)) {
              if (key.startsWith(`${oldId}#`)) delete nextAuto[key];
            }
            savedRecordByOldId.set(oldId, mapped);
          }

          if (blockedComplete > 0) {
            toast.error(
              'Finish the remaining balance on the continuation row before marking it completed.',
              { id: 'resorting-input-balance' }
            );
          } else if (savedRecordByOldId.size > 0) {
            toast.success('Changes saved successfully!', { duration: 2500 });
          } else {
            toast.info('No packing conversion changes to save.', { duration: 2000 });
          }
        } catch (err) {
          console.error('Failed to save packing conversions:', err);
          toast.error(
            err instanceof Error ? err.message : 'Could not save packing conversion.',
            { id: 'packing-save-error' }
          );
        } finally {
          if (savedRecordByOldId.size > 0) {
            setPackingConversionRows(nextRows);
            setPackingSplitRows(nextSplits);
            setPackingAutoById(nextAuto);
            setInputBaselines((prev) => {
              let baseRows: PackingConversionRow[] = [];
              let baseSplits: Record<string, PackingSplitRow[]> = {};
              let baseAuto: Record<string, PackingAutoLegState> = {};
              try {
                baseRows = JSON.parse(prev.packingConversion.rows) as PackingConversionRow[];
                const extras = JSON.parse(prev.packingConversion.extras ?? '{}') as {
                  splits?: Record<string, PackingSplitRow[]>;
                  auto?: Record<string, PackingAutoLegState>;
                };
                baseSplits = extras.splits ?? {};
                baseAuto = extras.auto ?? {};
              } catch {
                // ignore malformed snapshot
              }
              const updatedBaseRows = [...baseRows];
              for (const [oldId, mapped] of savedRecordByOldId.entries()) {
                const pos = updatedBaseRows.findIndex((r) => r.id === oldId);
                if (pos >= 0) updatedBaseRows[pos] = mapped.row;
                else updatedBaseRows.push(mapped.row);
                delete baseSplits[oldId];
                if (mapped.splits.length > 0) baseSplits[mapped.row.id] = mapped.splits;
                for (const key of Object.keys(baseAuto)) {
                  if (key.startsWith(`${oldId}#`)) delete baseAuto[key];
                }
              }
              return {
                ...prev,
                packingConversion: {
                  rows: JSON.stringify(updatedBaseRows),
                  continuation: '',
                  extras: JSON.stringify({ splits: baseSplits, auto: baseAuto }),
                },
              };
            });
          }
          setSaving(false);
        }
        return;
      }

      const isInputEntryDirty = (
        entryKind: 'pdi' | 'repacking' | 'rfc',
        row: { id: string; checked: boolean },
        chain: InputContinuationRow[]
      ): boolean => {
        if (inputRowIsEdited(entryKind, row) || row.checked) return true;
        if (chain.some((child) => inputContinuationIsEdited(entryKind, child.key))) return true;
        const prefix = `${row.id}#`;
        return Array.from(inputContinuationBaselineMaps[entryKind].keys()).some(
          (key) => key.startsWith(prefix) && !(key in inputContinuationById)
        );
      };

      const buildEntryDaysPayload = (
        row: {
          dbId?: number | string;
          date: string;
          resortingDate: string;
          cartons: string;
          okQty: string;
          rejected: string;
          remarks: string;
        },
        chain: InputContinuationRow[]
      ): EntryDayPayload[] => {
        const days: EntryDayPayload[] = [
          {
            ...(row.dbId !== undefined ? { id: row.dbId } : {}),
            resorting_date: row.resortingDate || row.date || todayIsoDate(),
            cartons: asNum(row.cartons),
            ok_cartons: asNum(row.okQty),
            rejected_cartons: asNum(row.rejected),
            remarks: row.remarks.trim() || null,
          },
        ];
        for (const child of chain) {
          const hasContent =
            child.okQty > 0 ||
            child.rejected > 0 ||
            child.remarks.trim() !== '';
          if (!hasContent) break;
          days.push({
            ...(child.dbId !== undefined ? { id: child.dbId } : {}),
            resorting_date: child.date || row.resortingDate || row.date || todayIsoDate(),
            cartons: child.openingCartons,
            ok_cartons: child.okQty,
            rejected_cartons: child.rejected,
            remarks: child.remarks.trim() || null,
          });
        }
        return days;
      };

      const commitSavedBatchContinuations = (
        entryKind: 'pdi' | 'repacking' | 'rfc',
        savedBatches: Map<string, { row: { id: string }; continuations: Record<string, InputContinuationState> }>,
        setRows: React.Dispatch<React.SetStateAction<any[]>>,
        nextRows: Array<{ id: string }>
      ) => {
        const nextCont = { ...inputContinuationById };
        for (const [oldId, mapped] of savedBatches.entries()) {
          for (const key of Object.keys(nextCont)) {
            if (key.startsWith(`${oldId}#`) || key.startsWith(`${mapped.row.id}#`)) {
              delete nextCont[key];
            }
          }
          Object.assign(nextCont, mapped.continuations);
        }
        setRows(nextRows);
        setInputContinuationById(nextCont);
        setInputBaselines((prev) => {
          let baseRows: Array<{ id: string }> = [];
          try {
            baseRows = JSON.parse(prev[entryKind].rows) as Array<{ id: string }>;
          } catch {
            // ignore malformed snapshot
          }
          const updatedBaseRows = [...baseRows];
          for (const [oldId, mapped] of savedBatches.entries()) {
            const pos = updatedBaseRows.findIndex((r) => r.id === oldId);
            if (pos >= 0) updatedBaseRows[pos] = mapped.row;
            else updatedBaseRows.push(mapped.row);
          }
          return {
            ...prev,
            [entryKind]: {
              rows: JSON.stringify(updatedBaseRows),
              continuation: continuationSnapshot(nextCont, entryKind),
            },
          };
        });
      };

      if (kind === 'rfc') {
        const isBlankRfcRow = (row: RfcRow): boolean =>
          row.dbId === undefined &&
          !row.batchId.trim() &&
          !row.bottleName.trim() &&
          !row.packSize.trim() &&
          !row.packType.trim() &&
          !row.cartons.trim() &&
          !row.defect.trim() &&
          !row.okQty.trim() &&
          !row.rejected.trim() &&
          !row.remarks.trim();

        const nextRows = [...rfcRows];
        const savedRecordByOldId = new Map<string, { row: RfcRow; continuations: Record<string, InputContinuationState> }>();
        let blockedComplete = 0;

        setSaving(true);
        try {
          for (let idx = 0; idx < nextRows.length; idx += 1) {
            const row = nextRows[idx];
            if (isBlankRfcRow(row)) continue;

            const cartons = asNum(row.cartons);
            const chain = buildInputContinuationChain(row.id, cartons, row.okQty, row.rejected);
            if (!isInputEntryDirty('rfc', row, chain)) continue;

            const leafBalance = inputLeafBalance(row.id, cartons, row.okQty, row.rejected);
            if (row.checked && leafBalance > 0) {
              blockedComplete += 1;
              continue;
            }

            const bottleId = bottleIdByName.get(row.bottleName.trim().toLowerCase());
            if (!bottleId) {
              toast.error('Select a valid Bottle Name before saving Returned Stock.', {
                id: 'rfc-save-error',
              });
              return;
            }
            const batchId = row.batchId.trim();
            const packSize = asNum(row.packSize);
            const packType = row.packType.trim();
            if (packSize <= 0 || cartons <= 0 || !packType) {
              toast.error(
                'Pack Size (> 0), Pack Type, and Cartons (> 0) are required for Returned Stock.',
                { id: 'rfc-save-error' }
              );
              return;
            }
            const okCartons = asNum(row.okQty);
            const rejectedCartons = asNum(row.rejected);
            if (okCartons < 0 || rejectedCartons < 0 || okCartons + rejectedCartons > cartons) {
              toast.error('OK Qty + Rejected cannot exceed Cartons.', {
                id: 'rfc-save-error',
              });
              return;
            }

            const defectNames = row.defect
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean);
            const unknownDefects: string[] = [];
            const resolvedDefectIds: number[] = [];
            const seenDefectIds = new Set<number>();
            for (const name of defectNames) {
              const did = defectIdByName.get(name.toLowerCase());
              if (!did) {
                unknownDefects.push(name);
              } else if (!seenDefectIds.has(did)) {
                seenDefectIds.add(did);
                resolvedDefectIds.push(did);
              }
            }
            if (unknownDefects.length > 0) {
              toast.error(
                `Unknown defect name(s) in Returned Stock: ${unknownDefects.join(', ')}.`,
                { id: 'rfc-save-error' }
              );
              return;
            }

            const targetStatus = row.checked ? 'completed' : row.status;
            const daysPayload = buildEntryDaysPayload(row, chain);
            const savedRecords = await repackingRepository.saveReturnedStockBatch({
              ...(row.entryId ? { entry_id: row.entryId } : {}),
              entry_date: row.date || todayIsoDate(),
              batch_id: batchId,
              bottle_id: bottleId,
              pack_size: packSize,
              pack_type: packType,
              status: targetStatus,
              defect_ids: resolvedDefectIds,
              days: daysPayload,
            });

            const mappedBatch = hydrateReturnedStockBatch(savedRecords, bottleLookup);
            const mappedRow = mappedBatch.rows[0];
            if (mappedRow) {
              const oldId = row.id;
              nextRows[idx] = mappedRow;
              savedRecordByOldId.set(oldId, {
                row: mappedRow,
                continuations: mappedBatch.continuations,
              });
            }
          }

          if (blockedComplete > 0) {
            toast.error(
              'Finish the remaining balance on the continuation row before marking it completed.',
              { id: 'resorting-input-balance' }
            );
          } else if (savedRecordByOldId.size > 0) {
            toast.success('Changes saved successfully!', { duration: 2500 });
          } else {
            toast.info('No Returned Stock changes to save.', { duration: 2000 });
          }
        } catch (err) {
          console.error('Failed to save Returned Stock:', err);
          toast.error(
            err instanceof Error ? err.message : 'Could not save Returned Stock.',
            { id: 'rfc-save-error' }
          );
        } finally {
          if (savedRecordByOldId.size > 0) {
            commitSavedBatchContinuations('rfc', savedRecordByOldId, setRfcRows, nextRows);
          }
          setSaving(false);
        }
        return;
      }

      if (kind === 'pdi') {
        const isBlankPdiRow = (row: PdiRow): boolean =>
          row.dbId === undefined &&
          !row.batchId.trim() &&
          !row.bottleName.trim() &&
          !row.packSize.trim() &&
          !row.packType.trim() &&
          !row.cartons.trim() &&
          !row.defect.trim() &&
          !row.okQty.trim() &&
          !row.rejected.trim() &&
          !row.remarks.trim();

        const nextRows = [...pdiRows];
        const savedRecordByOldId = new Map<string, { row: PdiRow; continuations: Record<string, InputContinuationState> }>();
        let blockedComplete = 0;

        setSaving(true);
        try {
          for (let idx = 0; idx < nextRows.length; idx += 1) {
            const row = nextRows[idx];
            if (isBlankPdiRow(row)) continue;

            const cartons = asNum(row.cartons);
            const chain = buildInputContinuationChain(row.id, cartons, row.okQty, row.rejected);
            if (!isInputEntryDirty('pdi', row, chain)) continue;

            const leafBalance = inputLeafBalance(row.id, cartons, row.okQty, row.rejected);
            if (row.checked && leafBalance > 0) {
              blockedComplete += 1;
              continue;
            }

            const bottleId = bottleIdByName.get(row.bottleName.trim().toLowerCase());
            if (!bottleId) {
              toast.error('Select a valid Bottle Name before saving PDI.', {
                id: 'pdi-save-error',
              });
              return;
            }
            if (cartons <= 0) {
              toast.error('Cartons (> 0) is required before saving PDI.', {
                id: 'pdi-save-error',
              });
              return;
            }
            const okCartons = asNum(row.okQty);
            const rejectedCartons = asNum(row.rejected);
            if (okCartons < 0 || rejectedCartons < 0 || okCartons + rejectedCartons > cartons) {
              toast.error('OK Qty + Rejected cannot exceed Cartons.', {
                id: 'pdi-save-error',
              });
              return;
            }

            const targetStatus = row.checked ? 'completed' : row.status;
            const daysPayload = buildEntryDaysPayload(row, chain);
            const savedRecords = await repackingRepository.savePdiBatch({
              ...(row.entryId ? { entry_id: row.entryId } : {}),
              pdi_date: row.date || todayIsoDate(),
              batch_id: row.batchId.trim() || null,
              bottle_id: bottleId,
              pack_size: row.packSize.trim() || null,
              pack_type: row.packType.trim() || null,
              status: targetStatus,
              days: daysPayload,
            });

            const mappedBatch = hydratePdiBatch(savedRecords, bottleLookup);
            const mappedRow = mappedBatch.rows[0];
            if (mappedRow) {
              const oldId = row.id;
              nextRows[idx] = mappedRow;
              savedRecordByOldId.set(oldId, {
                row: mappedRow,
                continuations: mappedBatch.continuations,
              });
            }
          }

          if (blockedComplete > 0) {
            toast.error(
              'Finish the remaining balance on the continuation row before marking it completed.',
              { id: 'resorting-input-balance' }
            );
          } else if (savedRecordByOldId.size > 0) {
            toast.success('Changes saved successfully!', { duration: 2500 });
          } else {
            toast.info('No PDI changes to save.', { duration: 2000 });
          }
        } catch (err) {
          console.error('Failed to save PDI:', err);
          toast.error(
            err instanceof Error ? err.message : 'Could not save PDI.',
            { id: 'pdi-save-error' }
          );
        } finally {
          if (savedRecordByOldId.size > 0) {
            commitSavedBatchContinuations('pdi', savedRecordByOldId, setPdiRows, nextRows);
          }
          setSaving(false);
        }
        return;
      }

      if (kind === 'repacking') {
        const isBlankRepackingRow = (row: RepackingRow): boolean =>
          row.dbId === undefined &&
          !row.batchId.trim() &&
          !row.bottleName.trim() &&
          !row.packSize.trim() &&
          !row.packType.trim() &&
          !row.cartons.trim() &&
          !row.okQty.trim() &&
          !row.rejected.trim() &&
          !row.remarks.trim();

        const nextRows = [...repackingRows];
        const savedRecordByOldId = new Map<string, { row: RepackingRow; continuations: Record<string, InputContinuationState> }>();
        let blockedComplete = 0;

        setSaving(true);
        try {
          for (let idx = 0; idx < nextRows.length; idx += 1) {
            const row = nextRows[idx];
            if (isBlankRepackingRow(row)) continue;

            const cartons = asNum(row.cartons);
            const chain = buildInputContinuationChain(row.id, cartons, row.okQty, row.rejected);
            if (!isInputEntryDirty('repacking', row, chain)) continue;

            const leafBalance = inputLeafBalance(row.id, cartons, row.okQty, row.rejected);
            if (row.checked && leafBalance > 0) {
              blockedComplete += 1;
              continue;
            }

            const bottleId = bottleIdByName.get(row.bottleName.trim().toLowerCase());
            if (!bottleId) {
              toast.error('Select a valid Bottle Name before saving Repacking.', {
                id: 'repacking-save-error',
              });
              return;
            }
            if (cartons <= 0) {
              toast.error('Cartons (> 0) is required before saving Repacking.', {
                id: 'repacking-save-error',
              });
              return;
            }
            const okCartons = asNum(row.okQty);
            const rejectedCartons = asNum(row.rejected);
            if (okCartons < 0 || rejectedCartons < 0 || okCartons + rejectedCartons > cartons) {
              toast.error('OK Qty + Rejected cannot exceed Cartons.', {
                id: 'repacking-save-error',
              });
              return;
            }

            const packSizeTrimmed = row.packSize.trim();
            const parsedPackSize = packSizeTrimmed === '' ? null : asNum(packSizeTrimmed);
            const targetStatus = row.checked ? 'completed' : row.status;
            const daysPayload = buildEntryDaysPayload(row, chain);
            const savedRecords = await repackingRepository.saveRepackingBatch({
              ...(row.entryId ? { entry_id: row.entryId } : {}),
              entry_date: row.date || todayIsoDate(),
              batch_id: row.batchId.trim(),
              bottle_id: bottleId,
              pack_size: parsedPackSize,
              pack_type: row.packType.trim(),
              status: targetStatus,
              days: daysPayload,
            });

            const mappedBatch = hydrateRepackingBatch(savedRecords, bottleLookup);
            const mappedRow = mappedBatch.rows[0];
            if (mappedRow) {
              const oldId = row.id;
              nextRows[idx] = mappedRow;
              savedRecordByOldId.set(oldId, {
                row: mappedRow,
                continuations: mappedBatch.continuations,
              });
            }
          }

          if (blockedComplete > 0) {
            toast.error(
              'Finish the remaining balance on the continuation row before marking it completed.',
              { id: 'resorting-input-balance' }
            );
          } else if (savedRecordByOldId.size > 0) {
            toast.success('Changes saved successfully!', { duration: 2500 });
          } else {
            toast.info('No Repacking changes to save.', { duration: 2000 });
          }
        } catch (err) {
          console.error('Failed to save Repacking:', err);
          toast.error(
            err instanceof Error ? err.message : 'Could not save Repacking.',
            { id: 'repacking-save-error' }
          );
        } finally {
          if (savedRecordByOldId.size > 0) {
            commitSavedBatchContinuations('repacking', savedRecordByOldId, setRepackingRows, nextRows);
          }
          setSaving(false);
        }
        return;
      }
    }
    // Save every dirty sheet (both explicit dirtyKinds and any detected diff);
    // otherwise save the active sheet. Reconcile each kind incrementally so
    // confirmed saves are never lost if a subsequent sheet fails.
    const dirtySet = new Set<ResortingKind>([...dirtyKinds, ...reportKindsWithChanges]);
    const kinds: ResortingKind[] = dirtySet.size > 0
      ? (['sqc', 'qc', 'numbering'] as const).filter((kind) => dirtySet.has(kind))
      : (isResortingKind(selectedLog.kind) ? [selectedLog.kind] : ['sqc']);
    const savedKinds: ResortingKind[] = [];
    const savedDates = new Set<string>();
    setSaving(true);
    try {
      for (const kind of kinds) {
        const items = buildSaveItems(kind);
        const rawRecords = await repackingRepository.saveResortingLogs(kind, items);
        // Invalidate any older in-flight GET so it cannot overwrite the fresh POST response.
        coreFetchSeqRef.current += 1;
        savedKinds.push(kind);
        for (const item of items) {
          const d = normalizeIsoDate(item.resorting_date);
          if (d) savedDates.add(d);
        }
        const normalizedRecords = rawRecords.map((rec) => {
          const normalizedDate = normalizeIsoDate(rec.resorting_date) || asText(rec.resorting_date);
          if (normalizedDate) savedDates.add(normalizedDate);
          return {
            ...rec,
            resorting_date: normalizedDate,
          };
        });
        const reconciled = reconcileResortingRecords(normalizedRecords, detailRowsByKind[kind]);

        setSavedResortingLogs((prev) => [
          ...prev.filter((rec) => rec.kind !== kind),
          ...normalizedRecords,
        ]);
        setResortingDateByUiId((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (kindFromUiId(key) === kind) delete next[key];
          }
          for (const rec of reconciled) {
            const uiId = rec.depth === 0 ? rec.source_key : `${rec.source_key}#${rec.depth}`;
            next[uiId] = rec.resorting_date;
          }
          return next;
        });
        setChildProgressById((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (kindFromUiId(key) === kind) delete next[key];
          }
          for (const rec of reconciled) {
            if (rec.depth === 0) continue;
            next[`${rec.source_key}#${rec.depth}`] = { okQty: rec.ok_qty, rejected: rec.rejected };
          }
          return next;
        });
        setResortingBatches((prev) => {
          const parentBySourceKey = new Map<string, ResortingLogRecord>();
          for (const rec of reconciled) {
            if (rec.depth === 0) parentBySourceKey.set(rec.source_key, rec);
          }
          return prev.map((batch) => {
            if (batch.kind !== kind) return batch;
            const parent = parentBySourceKey.get(batch.sourceKey);
            return parent
              ? setBatchProgress(batch, parent.opening_packs, parent.ok_qty, parent.rejected)
              : batch;
          });
        });
        setDirtyKinds((prev) => {
          if (!prev.has(kind)) return prev;
          const next = new Set(prev);
          next.delete(kind);
          return next;
        });
      }
      toast.success('Changes saved successfully!', { duration: 2500 });
    } catch (err) {
      console.error('Failed to save resorting logs:', err);
      toast.error(
        errorMessageOf(err, 'Could not save the resorting logs. Please try again.'),
        { id: 'resorting-save-error' }
      );
    } finally {
      if (savedKinds.length > 0) {
        const dates = [...savedDates];
        for (const d of dates) {
          repackingRepository.invalidateRepackingCache(d);
        }
        repackingRepository.invalidateRepackingCache('');
        repackingRepository.emitSync({
          source: 'resorting',
          kinds: savedKinds,
          dates,
          originId: syncOriginIdRef.current,
        });
      }
      setSaving(false);
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    if (selectedLog.kind === 'report') {
      setExporting(true);
      try {
        await exportResortingReportToExcel({
          reportSubTab,
          reportDate,
          reportMonth,
          reportData,
        });
      } finally {
        setExporting(false);
      }
      return;
    }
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
          rfc: 'Returned Stock - Resorting Log',
        };
        const statusLabel = statusFilter === 'completed' ? 'Completed' : 'Pending';
        const exportedOn = `${todayDisplayDate()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;
        let columns: string[] = [];
        let rows: any[][] = [];
        const expandInputRows = <T,>(
          list: T[],
          parentRow: (row: T) => (string | number)[],
          chain: (row: T) => InputContinuationRow[],
          childRow: (child: InputContinuationRow, row: T) => (string | number)[]
        ): (string | number)[][] => list.flatMap((row) => [
          parentRow(row),
          ...chain(row).map((child) => childRow(child, row)),
        ]);
        const pdiExportList = pdiRows
          .filter((r) => r.status === statusFilter)
          .filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate));
        const packingExportList = packingConversionRows
          .filter((r) => r.status === statusFilter)
          .filter((r) => statusFilter !== 'completed' || matchesDateRange(r.date, fromDate, toDate));
        const repackingExportList = repackingRows
          .filter((r) => r.status === statusFilter)
          .filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate));
        const rfcExportList = rfcRows
          .filter((r) => r.status === statusFilter)
          .filter((r) => statusFilter !== 'completed' || matchesDateRange(r.resortingDate, fromDate, toDate));
        if (kind === 'pdi') {
          columns = ['Date','Batch ID','Bottle Name','Pack Type','Pack Size','Cartons','Bottles','Defects','Resorting Date','OK Qty (Cartons)','Rejected (Cartons)','Balance (Cartons)','Balance Qty','Remarks'];
          rows = expandInputRows(
            pdiExportList,
            (r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packType, r.packSize, r.cartons, r.bottles, r.defect, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, autoCartonBalanceQty(r.packSize, r.balance), r.remarks],
            (r) => buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected),
            (c, r) => ['', '', '', '', '', '', '', '', formatEntryDate(c.date), c.okQty > 0 ? c.okQty : '', c.rejected > 0 ? c.rejected : '', c.balance, asNum(r.packSize) > 0 ? c.balance * asNum(r.packSize) : '', c.remarks]
          );
        } else if (kind === 'packingConversion') {
          columns = ['Date','Batch ID','Bottle Name','Pack Type','Pack Size','Cartons','Bottles','Repack Size','Repack Type','Repack Cartons','OK Qty (Bottles)','Rejected (Bottles)','Balance (Bottles)','Balance Qty','Remark'];
          rows = packingExportList.flatMap((row) => {
            const chain = buildPackingChain(row);
            const parentRow = [
              formatEntryDate(row.date), row.batchId, row.bottleName, row.packType, row.packSize,
              row.cartons, chain.sourceBottles, row.repackSize, row.repackType,
              chain.parentCalc.repackCartons || '',
              chain.parentCalc.okBottles > 0 ? chain.parentCalc.okBottles : '',
              chain.parentCalc.rejectedBottles > 0 ? chain.parentCalc.rejectedBottles : '',
              chain.parentCalc.balanceBottles > 0 ? chain.parentCalc.balanceBottles : '',
              chain.parentCalc.balanceBottles > 0 ? chain.parentCalc.balanceBottles : '',
              row.remark,
            ];
            const manualRows = chain.manual.map((leg) => [
              formatEntryDate(leg.split?.date ?? ''), '', '', '', '', '', '', leg.split?.repackSize ?? '',
              leg.split?.repackType ?? '', leg.calc.repackCartons || '',
              leg.calc.okBottles > 0 ? leg.calc.okBottles : '',
              leg.calc.rejectedBottles > 0 ? leg.calc.rejectedBottles : '',
              leg.calc.balanceBottles > 0 ? leg.calc.balanceBottles : '',
              leg.calc.balanceBottles > 0 ? leg.calc.balanceBottles : '',
              leg.split?.remark ?? '',
            ]);
            const autoRows = chain.auto.map((leg) => [
              formatEntryDate(leg.state?.date ?? ''), '', '', '', '', '', '', leg.state?.repackSize ?? '',
              leg.state?.repackType ?? '', leg.calc.repackCartons || '',
              leg.calc.okBottles > 0 ? leg.calc.okBottles : '',
              leg.calc.rejectedBottles > 0 ? leg.calc.rejectedBottles : '',
              leg.calc.balanceBottles > 0 ? leg.calc.balanceBottles : '',
              leg.calc.balanceBottles > 0 ? leg.calc.balanceBottles : '',
              leg.state?.remark ?? '',
            ]);
            return [parentRow, ...manualRows, ...autoRows];
          });
        } else if (kind === 'repacking') {
          columns = ['Date','Batch ID','Bottle Name','Pack Type','Pack Size','Cartons','Bottles','Resorting Date','OK Qty (Cartons)','Rejected (Cartons)','Balance (Cartons)','Balance Qty','Remarks'];
          rows = expandInputRows(
            repackingExportList,
            (r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packType, r.packSize, r.cartons, r.bottles, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, autoCartonBalanceQty(r.packSize, r.balance), r.remarks],
            (r) => buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected),
            (c, r) => ['', '', '', '', '', '', '', formatEntryDate(c.date), c.okQty > 0 ? c.okQty : '', c.rejected > 0 ? c.rejected : '', c.balance, asNum(r.packSize) > 0 ? c.balance * asNum(r.packSize) : '', c.remarks]
          );
        } else {
          columns = ['Date','Batch ID','Bottle Name','Pack Type','Pack Size','Cartons','Bottles','Resorting Date','OK Qty (Cartons)','Rejected (Cartons)','Balance (Cartons)','Balance Qty','Remarks'];
          rows = expandInputRows(
            rfcExportList,
            (r) => [formatEntryDate(r.date), r.batchId, r.bottleName, r.packType, r.packSize, r.cartons, r.bottles, formatEntryDate(r.resortingDate), r.okQty, r.rejected, r.balance, autoCartonBalanceQty(r.packSize, r.balance), r.remarks],
            (r) => buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected),
            (c, r) => ['', '', '', '', '', '', '', formatEntryDate(c.date), c.okQty > 0 ? c.okQty : '', c.rejected > 0 ? c.rejected : '', c.balance, asNum(r.packSize) > 0 ? c.balance * asNum(r.packSize) : '', c.remarks]
          );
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

      const sqcExportView = activeKind === 'sqc' ? buildReportView(sqcDetailRows) : emptyView;
      const qcExportView = activeKind === 'qc' ? buildReportView(qcDetailRows) : emptyView;

      const sheetMeta: Record<Exclude<ResortingKind, 'numbering'>, {
        sheet: string;
        file: string;
        rows: DisplayDetailRow[];
        totals: KindTotals;
      }> = {
        sqc: { sheet: 'SQC', file: 'SQC', rows: sqcExportView.rows, totals: sqcExportView.totals },
        qc: { sheet: 'QC HOLD', file: 'QC_HOLD', rows: qcExportView.rows, totals: qcExportView.totals },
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

      const writeSection = (sectionLabel: string | null, rows: DisplayDetailRow[], totals: KindTotals, pendingDateDefault = false) => {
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
              || (row.isChild
                ? todayIsoDate()
                : pendingDateDefault
                  ? shiftIsoByDays(todayIsoDate(), -1)
                  : row.productionDate);
            const data: (string | number)[] = [
              row.isChild ? '' : machineNo,
              row.isChild ? '' : bottleNameWithJobId(row),
              row.isChild ? '' : formatEntryDate(row.productionDate),
              !row.isChild && row.shift ? ROMAN_SHIFT[row.shift] || String(row.shift) : '',
            ];
            if (showLot) data.push(row.isChild ? '' : excelText(row.lotNo));
            data.push(
              row.isChild ? '' : excelText(row.packType),
              !row.isChild && row.pcsPerPack > 0 ? row.pcsPerPack : '',
              !row.isChild && row.packs > 0 ? row.packs : '',
              !row.isChild && row.pcsPerPack > 0 && row.packs > 0 ? row.pcsPerPack * row.packs : '',
              row.isChild ? '' : row.reason,
              row.isChild ? '' : row.cav,
              row.isChild ? '' : row.section,
              formatEntryDate(effectiveDate),
              isActive ? excelNumber(progress.okQty) : '',
              isActive ? excelNumber(progress.rejected) : '',
              isActive ? excelNumber(progress.balance) : '',
              isActive && row.pcsPerPack > 0 ? excelNumber(progress.balance * row.pcsPerPack) : '',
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
          '', '', '', '',
          excelNumber(totals.ok),
          excelNumber(totals.rejected),
          excelNumber(totals.balance),
          excelNumber(totals.balanceQty),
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
        writeSection('Pending', numberingPendingRows.rows, numberingPendingRows.totals, true);
        sheet.addRow([]).height = 6;
        writeSection('Completed', numberingCompletedRows.rows, numberingCompletedRows.totals, false);
      } else {
        const meta = sheetMeta[activeKind as Exclude<ResortingKind, 'numbering'>];
        writeSection(null, meta.rows, meta.totals, statusFilter === 'pending');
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

  const activeTabLoading = loading || secondaryLoading;
  const activeLoadError = [loadError, secondaryLoadError].filter(Boolean).join(' | ');

  return (
    <div className="prm-root" ref={rootRef}>
      <ResortingStyles />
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
            ['rfc', 'Returned Stock'],
            ['report', 'Report'],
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
            disabled={!canEdit || saving || statusFilter === 'all' || selectedCategory === 'report'}
            title={selectedCategory === 'report' ? 'Report view is read-only' : statusFilter === 'all' ? 'All Data is read-only' : undefined}
          >
            <Save className={saving ? 'animate-pulse' : ''} /> {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            className="prm-action-btn prm-action-btn--outline"
            type="button"
            onClick={handleRefresh}
            disabled={activeTabLoading}
            title="Refresh report data"
            aria-label="Refresh report data"
          >
            <RefreshCw className={activeTabLoading ? 'animate-spin' : ''} /> Refresh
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
        <div className="prm-filter-bar print:hidden mb-3 rounded-lg border border-slate-200 bg-white px-3 py-2 shadow-sm">
          <div className="flex flex-wrap items-center gap-2">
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

            <button
              type="button"
              aria-pressed={statusFilter === 'all'}
              onClick={() => handleStatusFilterChange('all')}
              className={`ml-3 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
                statusFilter === 'all'
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              All Data
            </button>

            {statusFilter === 'all' && (
              <div className="ml-4 flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs font-normal text-slate-700">
                  <span>From</span>
                  <input
                    type="date"
                    aria-label="All Data From Date"
                    value={allDataFilters.fromDate}
                    onChange={(event) => setAllDataFilters((prev) => ({ ...prev, fromDate: event.target.value }))}
                    className={ALL_DATA_CONTROL_CLASS}
                  />
                </label>
                <label className="flex items-center gap-1.5 text-xs font-normal text-slate-700">
                  <span>To</span>
                  <input
                    type="date"
                    aria-label="All Data To Date"
                    value={allDataFilters.toDate}
                    onChange={(event) => setAllDataFilters((prev) => ({ ...prev, toDate: event.target.value }))}
                    className={ALL_DATA_CONTROL_CLASS}
                  />
                </label>
              </div>
            )}

            {hasUnsavedChanges && (
              <span className={`prm-unsaved-badge${statusFilter === 'all' ? ' ml-auto' : ''}`} role="status" aria-live="polite">
                <span className="prm-unsaved-dot" aria-hidden="true"></span>
                Unsaved changes click Save to apply
              </span>
            )}

            {statusFilter !== 'all' && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {statusFilter === 'completed' && (
                  <>
                    <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                      <span>From</span>
                      <input
                        type="date"
                        aria-label="From Date"
                        value={fromDate}
                        onChange={(event) => setFromDate(event.target.value)}
                        className="h-7 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </label>
                    <span className="text-slate-400" aria-hidden="true"></span>
                    <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                      <span>To </span>
                      <input
                        type="date"
                        aria-label="To Date"
                        value={toDate}
                        onChange={(event) => setToDate(event.target.value)}
                        className="h-7 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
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
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </>
                )}

                <div className="relative w-full sm:w-64 sm:max-w-full">
                  <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder="Search all columns..."
                    aria-label="Search rows across all columns"
                    className="h-7 w-full rounded-md border border-slate-300 bg-white py-1 pl-7 pr-7 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      title="Clear search"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {statusFilter === 'all' && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
              {allDataHasColumn('MC No') && (
                <MultiSelectFilter
                  label="MC No"
                  options={allDataFilterOptions.mcNos}
                  value={allDataFilters.mcNos}
                  onChange={(mcNos) => setAllDataFilters((prev) => ({ ...prev, mcNos }))}
                  widthClass="min-w-16"
                />
              )}

              {allDataHasColumn('Bottle Name') && (
                <div className="w-56">
                  <BottleNameCombobox
                    value={allDataFilters.bottleName}
                    options={bottleOptions}
                    placeholder="Bottle Name"
                    ariaLabel="Filter by Bottle Name"
                    className={`${ALL_DATA_CONTROL_CLASS} w-full`}
                    onChange={(bottleName) => setAllDataFilters((prev) => ({ ...prev, bottleName }))}
                    onSelect={(bottleName) => setAllDataFilters((prev) => ({ ...prev, bottleName }))}
                  />
                </div>
              )}

              {allDataHasColumn('Shift') && (
                <MultiSelectFilter
                  label="Shift"
                  options={allDataFilterOptions.shifts}
                  value={allDataFilters.shifts}
                  onChange={(shifts) => setAllDataFilters((prev) => ({ ...prev, shifts }))}
                />
              )}

              {allDataHasColumn('Defects') && (
                <div className="w-60">
                  <CellDefectsDropdown
                    cellKey="filter:defects"
                    activeOpenKey={activeDefectCellKey}
                    onToggleOpen={setActiveDefectCellKey}
                    value={allDataFilters.defects.join(', ')}
                    onChange={(raw) => setAllDataFilters((prev) => ({
                      ...prev,
                      defects: raw ? raw.split(',').map((defect) => defect.trim()).filter(Boolean) : [],
                    }))}
                    defectGroups={defectGroups}
                    triggerClassName={`${ALL_DATA_CONTROL_CLASS} flex w-full items-center justify-between gap-1 overflow-hidden cursor-pointer`}
                    openTriggerClassName="!border-blue-600 ring-1 ring-blue-500"
                  />
                </div>
              )}

              {allDataHasColumn('Mould') && (
                <input
                  type="text"
                  value={allDataFilters.mould}
                  onChange={(event) => setAllDataFilters((prev) => ({ ...prev, mould: event.target.value.toUpperCase() }))}
                  placeholder="Mould"
                  aria-label="Filter by Mould"
                  className={`${ALL_DATA_CONTROL_CLASS} w-20`}
                />
              )}

              {allDataHasColumn('Section') && (
                <input
                  type="text"
                  value={allDataFilters.section}
                  onChange={(event) => setAllDataFilters((prev) => ({ ...prev, section: event.target.value.toUpperCase() }))}
                  placeholder="Section"
                  aria-label="Filter by Section"
                  className={`${ALL_DATA_CONTROL_CLASS} w-20`}
                />
              )}

              <button
                type="button"
                onClick={() => setAllDataFilters(defaultAllDataFilters())}
                className={`${ALL_DATA_CONTROL_CLASS} inline-flex items-center gap-1 whitespace-nowrap hover:bg-slate-50 cursor-pointer`}
              >
                <X size={12} aria-hidden="true" />
                Clear Filters
              </button>
            </div>
          )}
        </div>

        {activeTabLoading && (
          <p className="prm-status">Loading saved Resorting entries…</p>
        )}
        {activeLoadError && (
          <p className="prm-status prm-status--error">{activeLoadError}</p>
        )}
        {!activeTabLoading && activeEntryCount === 0 && (showResortingReport || statusFilter !== 'pending') && (() => {
          const tabNames: Record<CategoryKind, string> = {
            sqc: 'SQC',
            qc: 'QC - HOLD',
            numbering: 'Numbering',
            pdi: 'PDI',
            packingConversion: 'Packing Conversion',
            repacking: 'Repacking',
            rfc: 'Returned Stock',
            report: 'Report',
          };
          const tabName = tabNames[selectedLog.kind];
          if (rawTabCount === 0) {
            return <p className="prm-status">No {tabName} entries returned from the backend.</p>;
          }
          if (statusFilter === 'pending') {
            return (
              <p className="prm-status">
                No pending {tabName} entries ({rawTabCount} saved record{rawTabCount === 1 ? '' : 's'} exist in{' '}
                <button
                  type="button"
                  onClick={() => handleStatusFilterChange('all')}
                  className="font-semibold text-blue-700 underline hover:text-blue-900"
                >
                  All Data
                </button>
                ).
              </p>
            );
          }
          if (statusFilter === 'completed') {
            return (
              <p className="prm-status">
                No completed {tabName} entries match {fromDate ? formatEntryDate(fromDate) : 'start'}–{toDate ? formatEntryDate(toDate) : 'end'} ({rawTabCount} saved record{rawTabCount === 1 ? '' : 's'} total —{' '}
                <button
                  type="button"
                  onClick={() => handleStatusFilterChange('all')}
                  className="font-semibold text-blue-700 underline hover:text-blue-900"
                >
                  View All Data
                </button>
                ).
              </p>
            );
          }
          return (
            <p className="prm-status">
              No {tabName} entries match the active filters ({rawTabCount} saved record{rawTabCount === 1 ? '' : 's'} exist — adjust dates or{' '}
              <button
                type="button"
                onClick={() => setAllDataFilters((prev) => ({ ...prev, fromDate: '', toDate: '' }))}
                className="font-semibold text-blue-700 underline hover:text-blue-900"
              >
                show all dates
              </button>
              ).
            </p>
          );
        })()}
        </>
        )}

        <div className="prm-report-left w-full min-w-0">
              {(() => {
                const activeKind = selectedLog.kind;
                if (activeKind === 'report') return null;
                const label: Record<CategoryKind, string> = {
                  sqc: 'SQC - Resorting Log',
                  qc: 'QC Hold - Resorting Log',
                  numbering: 'Numbering - Resorting Log',
                  pdi: 'PDI - Resorting Log',
                  packingConversion: 'Packing Conversion - Resorting Log',
                  repacking: 'Repacking - Resorting Log',
                  rfc: 'Returned Stock - Resorting Log',
                  report: 'Report (QA-F-10)',
                };
                const statusLabel = statusFilter === 'all'
                  ? 'All Data'
                  : activeKind === 'numbering'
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
              {selectedLog?.kind === 'report' && (
                <ResortingReportsSection
                  subTab={reportSubTab}
                  onSubTabChange={setReportSubTab}
                  reportDate={reportDate}
                  onReportDateChange={setReportDate}
                  reportMonth={reportMonth}
                  onReportMonthChange={setReportMonth}
                  reportData={reportData}
                  defectCategoryByName={defectCategoryByName}
                  loading={activeTabLoading}
                  loadError={activeLoadError}
                />
              )}
              {selectedLog?.kind === 'sqc' && (
                <DetailTable
                  kind="sqc"
                  matrixLabel="SQC"
                  rows={sqcView.rows}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={statusFilter === 'all' ? false : canEdit}
                  viewOnly={statusFilter === 'all'}
                  editedUiIds={reportEditedUiIds}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No SQC records match the selected filters."
                  groupByMachine={statusFilter === 'pending'}
                  pendingDateDefault={statusFilter === 'pending'}
                  totals={statusFilter === 'pending' ? sqcView.totals : undefined}
                />
              )}
              {selectedLog?.kind === 'qc' && (
                <DetailTable
                  kind="qc"
                  matrixLabel="QC HOLD"
                  rows={qcView.rows}
                  allMachines={allMachines}
                  defectCategoryByName={defectCategoryByName}
                  canEdit={statusFilter === 'all' ? false : canEdit}
                  viewOnly={statusFilter === 'all'}
                  editedUiIds={reportEditedUiIds}
                  progressFor={displayProgressFor}
                  onProgressChange={handleDisplayProgressChange}
                  {...datePickerProps}
                  emptyMessage="No QC HOLD records match the selected filters."
                  note="Note : Amber colour of the bottle is within specification."
                  groupByMachine={statusFilter === 'pending'}
                  pendingDateDefault={statusFilter === 'pending'}
                  totals={statusFilter === 'pending' ? qcView.totals : undefined}
                />
              )}
              {selectedLog?.kind === 'numbering' && (
                <>
                  <div className="print:hidden">
                    <DetailTable
                      kind="numbering"
                      matrixLabel="NUMBERING"
                      rows={numberingView.rows}
                      allMachines={allMachines}
                      defectCategoryByName={defectCategoryByName}
                      canEdit={statusFilter === 'all' ? false : canEdit}
                      viewOnly={statusFilter === 'all'}
                      editedUiIds={reportEditedUiIds}
                      progressFor={displayProgressFor}
                      onProgressChange={handleDisplayProgressChange}
                      {...datePickerProps}
                      emptyMessage="No NUMBERING records match the selected filters."
                      groupByMachine={statusFilter === 'pending'}
                      pendingDateDefault={statusFilter === 'pending'}
                      totals={statusFilter === 'pending' ? numberingView.totals : undefined}
                    />
                  </div>
                  <div className="hidden print:block">
                    {(() => {
                      const pendingView = buildReportView(
                        allDetailRows.filter((row) => row.kind === 'numbering' && savedFinalBalanceFor(row) > 0)
                      );
                      const completedView = buildReportView(
                        allDetailRows
                          .filter((row) =>
                            row.kind === 'numbering'
                            && savedFinalBalanceFor(row) === 0
                            && reportMatchesResortingRange(row)
                          )
                          .sort(compareAllDataReportRows)
                      );
                      return (
                        <>
                          <div className="mb-2 mt-1 text-[11px] font-bold text-blue-900">Pending</div>
                          <DetailTable
                            kind="numbering"
                            matrixLabel="NUMBERING - PENDING"
                            rows={pendingView.rows}
                            allMachines={allMachines}
                            defectCategoryByName={defectCategoryByName}
                            canEdit={false}
                            editedUiIds={reportEditedUiIds}
                            progressFor={displayProgressFor}
                            onProgressChange={handleDisplayProgressChange}
                            {...datePickerProps}
                            emptyMessage="No pending NUMBERING records."
                            pendingDateDefault
                            totals={pendingView.totals}
                          />
                          <div className="mb-2 mt-4 text-[11px] font-bold text-blue-900">Completed</div>
                          <DetailTable
                            kind="numbering"
                            matrixLabel="NUMBERING - COMPLETED"
                            rows={completedView.rows}
                            allMachines={allMachines}
                            defectCategoryByName={defectCategoryByName}
                            canEdit={false}
                            editedUiIds={reportEditedUiIds}
                            progressFor={displayProgressFor}
                            onProgressChange={handleDisplayProgressChange}
                            {...datePickerProps}
                            emptyMessage="No completed NUMBERING records match the selected date range."
                            groupByMachine={false}
                          />
                        </>
                      );
                    })()}
                  </div>
                </>
              )}

              {selectedLog?.kind === 'pdi' && (statusFilter === 'all' || statusFilter === 'completed') && (
                <AllDataReadOnlySheet
                  kind="pdi"
                  title="PDI"
                  columns={PDI_TABLE_COLUMNS}
                  rows={pdiPageRows}
                  emptyMessage={statusFilter === 'all' ? 'No PDI records match the selected filters.' : 'No completed PDI records match the selected filters.'}
                  getContinuationRows={(rawRow) => {
                    const r = rawRow as PdiRow;
                    return buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected).filter(
                      (c) => isPersistedInputRow(c) || c.okQty > 0 || c.rejected > 0 || c.remarks.trim() !== ''
                    );
                  }}
                />
              )}
              {selectedLog?.kind === 'pdi' && statusFilter === 'pending' && (
                <div className="prm-report-left w-full min-w-0 overflow-visible">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">PDI</div>
                    <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setPdiRows((p) => [...p, emptyPdiRow()])} disabled={!canEdit}>
                      <Plus size={14} /> Add Row
                    </button>
                  </div>
                  <div className="prm-table-scroll">
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(PDI_TABLE_COLUMNS, true) }}
                  >
                    <InputTableLayout prefix="pdi" columns={PDI_TABLE_COLUMNS} showDeleteColumn />
                    <tbody>
                      {pdiPageRows.map((row) => {
                        const chain = buildInputContinuationChain(row.id, asNum(row.cartons), row.okQty, row.rejected);
                        return (
                          <React.Fragment key={row.id}>
                            <tr className={inputRowIsEdited('pdi', row) ? 'prm-row-edited' : undefined}>
                              <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updatePdiRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updatePdiRow(row.id, { date: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updatePdiRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" /></td>
                              <td className="prm-input-cell">
                                <BottleNameCombobox
                                  value={row.bottleName}
                                  options={bottleOptions}
                                  disabled={!canEdit || row.status === 'completed'}
                                  placeholder="Search bottle"
                                  ariaLabel="PDI bottle name"
                                  onChange={(bottleName) => updatePdiRow(row.id, { bottleName })}
                                  onSelect={(bottleName) => updatePdiRow(row.id, { bottleName })}
                                />
                              </td>
                              <td className="prm-input-cell">
                                <select className="prm-grid-progress-input" value={row.packType} disabled={!canEdit || row.status === 'completed'} aria-label="PDI pack type" onChange={(e) => updatePdiRow(row.id, { packType: e.target.value })}>
                                  <option value="">—</option>
                                  {packTypeOptionsFor(row).map((type) => <option key={type} value={type}>{type}</option>)}
                                </select>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updatePdiRow(row.id, { packSize: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updatePdiRow(row.id, { cartons: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} readOnly tabIndex={-1} title="Calculated: Pack Size × Cartons" aria-label="PDI bottles" /></td>
                              <td className="prm-input-cell">
                                <CellDefectsDropdown
                                  cellKey={`pdi:${row.id}`}
                                  activeOpenKey={activeDefectCellKey}
                                  onToggleOpen={setActiveDefectCellKey}
                                  value={row.defect}
                                  onChange={(defect) => updatePdiRow(row.id, { defect })}
                                  defectGroups={defectGroups}
                                  disabled={!canEdit || row.status === 'completed'}
                                />
                              </td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updatePdiRow(row.id, { resortingDate: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => commitCartonField('okQty', e.target.value, row.rejected, row.cartons, (patch) => updatePdiRow(row.id, patch))} title="OK Qty in cartons" aria-label="PDI OK Qty in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => commitCartonField('rejected', e.target.value, row.okQty, row.cartons, (patch) => updatePdiRow(row.id, patch))} title="Rejected in cartons" aria-label="PDI rejected in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} readOnly tabIndex={-1} title="Calculated: Cartons − (OK Qty + Rejected)" aria-label="PDI balance in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={autoCartonBalanceQty(row.packSize, row.balance)} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="PDI balance qty" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updatePdiRow(row.id, { remarks: e.target.value })} /></td>
                              <td className="prm-input-cell print:hidden">
                                <InputRowDeleteButton onClick={() => { void handleDeleteInputRow('pdi', row); }} disabled={!canEdit} />
                              </td>
                            </tr>
                            {chain.map((child) => (
                              <tr key={child.key} className={['prm-continuation-row', inputContinuationIsEdited('pdi', child.key) ? 'prm-row-edited' : ''].filter(Boolean).join(' ')}>
                                <td className="prm-input-cell prm-input-check-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell">
                                  <span className="prm-continuation-date">
                                    <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
                                    <input type="date" className="prm-grid-progress-input" value={child.date} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { date: e.target.value })} aria-label="PDI continuation date" />
                                  </span>
                                </td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.okQty > 0 ? String(child.okQty) : ''} onChange={(e) => commitCartonField('okQty', e.target.value, String(child.rejected), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="OK Qty in cartons" aria-label="PDI continuation OK Qty in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.rejected > 0 ? String(child.rejected) : ''} onChange={(e) => commitCartonField('rejected', e.target.value, String(child.okQty), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="Rejected in cartons" aria-label="PDI continuation rejected in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(child.balance)} readOnly tabIndex={-1} title="Calculated: Opening Cartons − (OK Qty + Rejected)" aria-label="PDI continuation balance in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={asNum(row.packSize) > 0 ? String(child.balance * asNum(row.packSize)) : ''} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="PDI continuation balance qty" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.remarks} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { remarks: e.target.value })} /></td>
                                <td className="prm-input-cell print:hidden" />
                              </tr>
                            ))}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                    {pdiPageRows.length > 0 && (
                      <InputSheetTotalFooter columns={PDI_TABLE_COLUMNS} values={pdiPendingTotals} showDeleteColumn />
                    )}
                  </table>
                  </div>
                </div>
              )}

              {selectedLog?.kind === 'packingConversion' && (statusFilter === 'all' || statusFilter === 'completed') && (
                <AllDataReadOnlySheet
                  kind="packingConversion"
                  title="Packing Conversion"
                  columns={PACKING_CONVERSION_TABLE_COLUMNS}
                  rows={packingConversionPageRows}
                  emptyMessage={statusFilter === 'all' ? 'No Packing Conversion records match the selected filters.' : 'No completed Packing Conversion records match the selected filters.'}
                  renderExtraRows={(rawRow) => {
                    const r = rawRow as PackingConversionRow;
                    const chain = buildPackingChain(r);
                    const columns = PACKING_CONVERSION_TABLE_COLUMNS.slice(1);
                    return [...chain.manual, ...chain.auto]
                      .filter((leg) => {
                        const progress = leg.calc.repackedBottles > 0 || leg.calc.rejectedBottles > 0;
                        const remark = (leg.split?.remark ?? leg.state?.remark ?? '').trim() !== '';
                        return progress || remark || leg.split?.dbLegId !== undefined;
                      })
                      .map((leg) => {
                        const view: AllDataPackingLegView = {
                          date: leg.split ? leg.split.date : leg.state?.date ?? '',
                          repackSize: leg.split ? leg.split.repackSize : leg.state?.repackSize ?? '',
                          repackType: leg.split ? leg.split.repackType : leg.state?.repackType ?? '',
                          repackCartons: leg.calc.repackCartons,
                          okBottles: leg.calc.okBottles,
                          rejectedBottles: leg.calc.rejectedBottles,
                          balanceBottles: leg.calc.balanceBottles,
                          remark: leg.split ? leg.split.remark : leg.state?.remark ?? '',
                        };
                        return allDataPackingLegRow(`${r.id}-${leg.key}`, view, columns);
                      });
                  }}
                />
              )}
              {selectedLog?.kind === 'packingConversion' && statusFilter === 'pending' && (
                <div className="prm-report-left w-full min-w-0 overflow-visible">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">Packing Conversion</div>
                    <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setPackingConversionRows((p) => [...p, emptyPackingConversionRow()])} disabled={!canEdit}>
                      <Plus size={14} /> Add Row
                    </button>
                  </div>
                  <div className="prm-table-scroll">
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(PACKING_CONVERSION_TABLE_COLUMNS, true) }}
                  >
                    <InputTableLayout prefix="packingConversion" columns={PACKING_CONVERSION_TABLE_COLUMNS} showDeleteColumn />
                    <tbody>
                      {packingConversionPageRows.map((row) => {
                        const chain = buildPackingChain(row);
                        const locked = !canEdit || row.status === 'completed';
                        const hasChildEdits = chain.manual.some((leg) => (leg.split ? packingSplitIsEdited(leg.split) : false))
                          || chain.auto.some((leg) => packingAutoIsEdited(leg.key));
                        const parentEdited = inputRowIsEdited('packingConversion', row) || hasChildEdits;
                        return (
                          <React.Fragment key={row.id}>
                            <tr className={parentEdited ? 'prm-row-edited' : undefined}>
                              <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updatePackingConversionRow(row.id, { checked: e.target.checked })} disabled={locked} /></td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updatePackingConversionRow(row.id, { date: e.target.value })} disabled={locked} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updatePackingConversionRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" disabled={locked} /></td>
                              <td className="prm-input-cell">
                                <BottleNameCombobox
                                  value={row.bottleName}
                                  options={bottleOptions}
                                  disabled={locked}
                                  placeholder="Search bottle"
                                  ariaLabel="Packing Conversion bottle name"
                                  onChange={(bottleName) => updatePackingConversionRow(row.id, { bottleName })}
                                  onSelect={(bottleName) => updatePackingConversionRow(row.id, { bottleName })}
                                />
                              </td>
                              <td className="prm-input-cell">
                                <select className="prm-grid-progress-input" value={row.packType} disabled={locked} aria-label="Packing Conversion pack type" onChange={(e) => updatePackingConversionRow(row.id, { packType: e.target.value })}>
                                  <option value="">—</option>
                                  {packTypeOptionsFor(row).map((type) => <option key={type} value={type}>{type}</option>)}
                                </select>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updatePackingConversionRow(row.id, { packSize: e.target.value })} disabled={locked} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updatePackingConversionRow(row.id, { cartons: e.target.value })} disabled={locked} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={chain.sourceBottles > 0 ? String(chain.sourceBottles) : ''} readOnly tabIndex={-1} title="Source bottles: Pack Size × Cartons" aria-label="Packing Conversion source bottles" /></td>
                              <td className="prm-input-cell">
                                <div className="flex items-center justify-center gap-1">
                                  <button type="button" className="prm-split-btn" onClick={() => addPackingSplit(row)} disabled={locked} title="Add split row" aria-label="Add Packing Conversion split row">+</button>
                                  <button type="button" className="prm-split-btn prm-split-btn--remove" onClick={() => removePackingSplit(row.id)} disabled={locked || chain.manual.length === 0} title="Remove last split row" aria-label="Remove last Packing Conversion split row">−</button>
                                </div>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.repackSize} onChange={(e) => updatePackingConversionRow(row.id, { repackSize: e.target.value })} /></td>
                              <td className="prm-input-cell">
                                <select className="prm-grid-progress-input" value={row.repackType} disabled={locked} aria-label="Packing Conversion repack type" onChange={(e) => updatePackingConversionRow(row.id, { repackType: e.target.value })}>
                                  <option value="">—</option>
                                  {repackTypeOptionsFor(row).map((type) => <option key={type} value={type}>{type}</option>)}
                                </select>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={chain.parentCalc.repackCartons > 0 ? String(chain.parentCalc.repackCartons) : ''} onChange={(e) => updatePackingConversionRow(row.id, { repackCartons: e.target.value })} title="Repack cartons" aria-label="Packing Conversion repack cartons" disabled={locked} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={chain.parentCalc.okBottles > 0 ? String(chain.parentCalc.okBottles) : ''} readOnly tabIndex={-1} title="Repack cartons × effective repack size" aria-label="Packing Conversion OK Qty in bottles" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={chain.parentCalc.rejectedBottles > 0 ? String(chain.parentCalc.rejectedBottles) : ''} onChange={(e) => updatePackingConversionRow(row.id, { rejected: e.target.value })} title="Rejected bottles" aria-label="Packing Conversion rejected bottles" disabled={locked} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(chain.parentCalc.balanceBottles)} readOnly tabIndex={-1} title="Opening bottles − repacked − rejected" aria-label="Packing Conversion balance in bottles" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(chain.parentCalc.balanceBottles)} readOnly tabIndex={-1} title="Remaining balance bottles" aria-label="Packing Conversion balance qty" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remark} onChange={(e) => updatePackingConversionRow(row.id, { remark: e.target.value })} disabled={locked} /></td>
                              <td className="prm-input-cell print:hidden">
                                <InputRowDeleteButton onClick={() => { void handleDeleteInputRow('packingConversion', row); }} disabled={!canEdit} />
                              </td>
                            </tr>
                            {chain.manual.map((leg) => {
                              const split = leg.split!;
                              return (
                                <tr key={split.id} className={['prm-continuation-row', packingSplitIsEdited(split) ? 'prm-row-edited' : ''].filter(Boolean).join(' ')}>
                                  <td className="prm-input-cell prm-input-check-cell" />
                                  <td className="prm-input-cell">
                                    <span className="prm-continuation-date">
                                      <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
                                      <input type="date" className="prm-grid-progress-input" value={split.date} onChange={(e) => updatePackingSplit(row.id, split.id, { date: e.target.value })} aria-label="Packing Conversion split date" disabled={locked} />
                                    </span>
                                  </td>
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell">
                                    <div className="flex items-center justify-center">
                                      <button type="button" className="prm-split-btn prm-split-btn--remove" onClick={() => removePackingSplit(row.id, split.id)} disabled={locked} title="Remove this split row" aria-label="Remove Packing Conversion split row">−</button>
                                    </div>
                                  </td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={split.repackSize} onChange={(e) => updatePackingSplit(row.id, split.id, { repackSize: e.target.value })} /></td>
                                  <td className="prm-input-cell">
                                    <select className="prm-grid-progress-input" value={split.repackType} disabled={locked} aria-label="Packing Conversion split repack type" onChange={(e) => updatePackingSplit(row.id, split.id, { repackType: e.target.value })}>
                                      <option value="">—</option>
                                      {repackTypeOptionsFor(split).map((type) => <option key={type} value={type}>{type}</option>)}
                                    </select>
                                  </td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.repackCartons > 0 ? String(leg.calc.repackCartons) : ''} onChange={(e) => updatePackingSplit(row.id, split.id, { repackCartons: e.target.value })} title="Repack cartons" aria-label="Packing Conversion split repack cartons" disabled={locked} /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.okBottles > 0 ? String(leg.calc.okBottles) : ''} readOnly tabIndex={-1} title="Repack cartons × effective repack size" aria-label="Packing Conversion split OK Qty in bottles" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.rejectedBottles > 0 ? String(leg.calc.rejectedBottles) : ''} onChange={(e) => updatePackingSplit(row.id, split.id, { rejected: e.target.value })} title="Rejected bottles" aria-label="Packing Conversion split rejected bottles" disabled={locked} /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(leg.calc.balanceBottles)} readOnly tabIndex={-1} title="Opening bottles − repacked − rejected" aria-label="Packing Conversion split balance in bottles" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(leg.calc.balanceBottles)} readOnly tabIndex={-1} title="Remaining balance bottles" aria-label="Packing Conversion split balance qty" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={split.remark} onChange={(e) => updatePackingSplit(row.id, split.id, { remark: e.target.value })} disabled={locked} /></td>
                                  <td className="prm-input-cell print:hidden" />
                                </tr>
                              );
                            })}
                            {chain.auto.map((leg) => {
                              const state = leg.state!;
                              return (
                                <tr key={leg.key} className={['prm-continuation-row', packingAutoIsEdited(leg.key) ? 'prm-row-edited' : ''].filter(Boolean).join(' ')}>
                                  <td className="prm-input-cell prm-input-check-cell" />
                                  <td className="prm-input-cell">
                                    <span className="prm-continuation-date">
                                      <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
                                      <input type="date" className="prm-grid-progress-input" value={state.date} onChange={(e) => updatePackingAuto(leg.key, { date: e.target.value })} aria-label="Packing Conversion continuation date" disabled={locked} />
                                    </span>
                                  </td>
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell" />
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={state.repackSize} onChange={(e) => updatePackingAuto(leg.key, { repackSize: e.target.value })} placeholder="Same size if blank" disabled={locked} /></td>
                                  <td className="prm-input-cell">
                                    <select className="prm-grid-progress-input" value={state.repackType} disabled={locked} aria-label="Packing Conversion continuation repack type" onChange={(e) => updatePackingAuto(leg.key, { repackType: e.target.value })}>
                                      <option value="">—</option>
                                      {repackTypeOptionsFor(state).map((type) => <option key={type} value={type}>{type}</option>)}
                                    </select>
                                  </td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.repackCartons > 0 ? String(leg.calc.repackCartons) : ''} onChange={(e) => updatePackingAuto(leg.key, { repackCartons: e.target.value })} title="Repack cartons" aria-label="Packing Conversion continuation repack cartons" disabled={locked} /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.okBottles > 0 ? String(leg.calc.okBottles) : ''} readOnly tabIndex={-1} title="Repack cartons × effective repack size" aria-label="Packing Conversion continuation OK Qty in bottles" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={leg.calc.rejectedBottles > 0 ? String(leg.calc.rejectedBottles) : ''} onChange={(e) => updatePackingAuto(leg.key, { rejected: e.target.value })} title="Rejected bottles" aria-label="Packing Conversion continuation rejected bottles" disabled={locked} /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(leg.calc.balanceBottles)} readOnly tabIndex={-1} title="Opening bottles − repacked − rejected" aria-label="Packing Conversion continuation balance in bottles" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(leg.calc.balanceBottles)} readOnly tabIndex={-1} title="Remaining balance bottles" aria-label="Packing Conversion continuation balance qty" /></td>
                                  <td className="prm-input-cell"><input className="prm-grid-progress-input" value={state.remark} onChange={(e) => updatePackingAuto(leg.key, { remark: e.target.value })} disabled={locked} /></td>
                                  <td className="prm-input-cell print:hidden" />
                                </tr>
                              );
                            })}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                    {packingConversionPageRows.length > 0 && (
                      <InputSheetTotalFooter columns={PACKING_CONVERSION_TABLE_COLUMNS} values={packingPendingTotals} showDeleteColumn />
                    )}
                  </table>
                  </div>
                </div>
              )}

              {selectedLog?.kind === 'repacking' && (statusFilter === 'all' || statusFilter === 'completed') && (
                <AllDataReadOnlySheet
                  kind="repacking"
                  title="Repacking"
                  columns={REPACKING_TABLE_COLUMNS}
                  rows={repackingPageRows}
                  emptyMessage={statusFilter === 'all' ? 'No Repacking records match the selected filters.' : 'No completed Repacking records match the selected filters.'}
                  getContinuationRows={(rawRow) => {
                    const r = rawRow as RepackingRow;
                    return buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected).filter(
                      (c) => isPersistedInputRow(c) || c.okQty > 0 || c.rejected > 0 || c.remarks.trim() !== ''
                    );
                  }}
                />
              )}
              {selectedLog?.kind === 'repacking' && statusFilter === 'pending' && (
                <div className="prm-report-left w-full min-w-0 overflow-visible">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">Repacking</div>
                    <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setRepackingRows((p) => [...p, emptyRepackingRow()])} disabled={!canEdit}>
                      <Plus size={14} /> Add Row
                    </button>
                  </div>
                  <div className="prm-table-scroll">
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(REPACKING_TABLE_COLUMNS, true) }}
                  >
                    <InputTableLayout prefix="repacking" columns={REPACKING_TABLE_COLUMNS} showDeleteColumn />
                    <tbody>
                      {repackingPageRows.map((row) => {
                        const chain = buildInputContinuationChain(row.id, asNum(row.cartons), row.okQty, row.rejected);
                        return (
                          <React.Fragment key={row.id}>
                            <tr className={inputRowIsEdited('repacking', row) ? 'prm-row-edited' : undefined}>
                              <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updateRepackingRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updateRepackingRow(row.id, { date: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updateRepackingRow(row.id, { batchId: e.target.value })} placeholder="Batch ID" /></td>
                              <td className="prm-input-cell">
                                <BottleNameCombobox
                                  value={row.bottleName}
                                  options={bottleOptions}
                                  disabled={!canEdit || row.status === 'completed'}
                                  placeholder="Search bottle"
                                  ariaLabel="Repacking bottle name"
                                  onChange={(bottleName) => updateRepackingRow(row.id, { bottleName })}
                                  onSelect={(bottleName) => updateRepackingRow(row.id, { bottleName })}
                                />
                              </td>
                              <td className="prm-input-cell">
                                <select className="prm-grid-progress-input" value={row.packType} disabled={!canEdit || row.status === 'completed'} aria-label="Repacking pack type" onChange={(e) => updateRepackingRow(row.id, { packType: e.target.value })}>
                                  <option value="">—</option>
                                  {packTypeOptionsFor(row).map((type) => <option key={type} value={type}>{type}</option>)}
                                </select>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updateRepackingRow(row.id, { packSize: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updateRepackingRow(row.id, { cartons: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} readOnly tabIndex={-1} title="Calculated: Pack Size × Cartons" aria-label="Repacking bottles" /></td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updateRepackingRow(row.id, { resortingDate: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => commitCartonField('okQty', e.target.value, row.rejected, row.cartons, (patch) => updateRepackingRow(row.id, patch))} title="OK Qty in cartons" aria-label="Repacking OK Qty in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => commitCartonField('rejected', e.target.value, row.okQty, row.cartons, (patch) => updateRepackingRow(row.id, patch))} title="Rejected in cartons" aria-label="Repacking rejected in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} readOnly tabIndex={-1} title="Calculated: Cartons − (OK Qty + Rejected)" aria-label="Repacking balance in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={autoCartonBalanceQty(row.packSize, row.balance)} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="Repacking balance qty" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updateRepackingRow(row.id, { remarks: e.target.value })} /></td>
                              <td className="prm-input-cell print:hidden">
                                <InputRowDeleteButton onClick={() => { void handleDeleteInputRow('repacking', row); }} disabled={!canEdit} />
                              </td>
                            </tr>
                            {chain.map((child) => (
                              <tr key={child.key} className={['prm-continuation-row', inputContinuationIsEdited('repacking', child.key) ? 'prm-row-edited' : ''].filter(Boolean).join(' ')}>
                                <td className="prm-input-cell prm-input-check-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell">
                                  <span className="prm-continuation-date">
                                    <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
                                    <input type="date" className="prm-grid-progress-input" value={child.date} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { date: e.target.value })} aria-label="Repacking continuation date" />
                                  </span>
                                </td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.okQty > 0 ? String(child.okQty) : ''} onChange={(e) => commitCartonField('okQty', e.target.value, String(child.rejected), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="OK Qty in cartons" aria-label="Repacking continuation OK Qty in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.rejected > 0 ? String(child.rejected) : ''} onChange={(e) => commitCartonField('rejected', e.target.value, String(child.okQty), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="Rejected in cartons" aria-label="Repacking continuation rejected in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(child.balance)} readOnly tabIndex={-1} title="Calculated: Opening Cartons − (OK Qty + Rejected)" aria-label="Repacking continuation balance in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={asNum(row.packSize) > 0 ? String(child.balance * asNum(row.packSize)) : ''} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="Repacking continuation balance qty" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.remarks} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { remarks: e.target.value })} /></td>
                                <td className="prm-input-cell print:hidden" />
                              </tr>
                            ))}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                    {repackingPageRows.length > 0 && (
                      <InputSheetTotalFooter columns={REPACKING_TABLE_COLUMNS} values={repackingPendingTotals} showDeleteColumn />
                    )}
                  </table>
                  </div>
                </div>
              )}

              {selectedLog?.kind === 'rfc' && (statusFilter === 'all' || statusFilter === 'completed') && (
                <AllDataReadOnlySheet
                  kind="rfc"
                  title="Returned Stock"
                  columns={RFC_TABLE_COLUMNS}
                  rows={rfcPageRows}
                  emptyMessage={statusFilter === 'all' ? 'No Returned Stock records match the selected filters.' : 'No completed Returned Stock records match the selected filters.'}
                  getContinuationRows={(rawRow) => {
                    const r = rawRow as RfcRow;
                    return buildInputContinuationChain(r.id, asNum(r.cartons), r.okQty, r.rejected).filter(
                      (c) => isPersistedInputRow(c) || c.okQty > 0 || c.rejected > 0 || c.remarks.trim() !== ''
                    );
                  }}
                />
              )}
              {selectedLog?.kind === 'rfc' && statusFilter === 'pending' && (
                <div className="prm-report-left w-full min-w-0 overflow-visible">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-bold text-slate-800">Returned Stock</div>
                    <button type="button" className="prm-action-btn prm-action-btn--outline" onClick={() => setRfcRows((p) => [...p, emptyRfcRow()])} disabled={!canEdit}>
                      <Plus size={14} /> Add Row
                    </button>
                  </div>
                  <div className="prm-table-scroll">
                  <table
                    className="prm-grid prm-grid--sqc prm-input-sheet table-fixed w-full text-xs"
                    style={{ minWidth: inputSheetMinWidth(RFC_TABLE_COLUMNS, true) }}
                  >
                    <InputTableLayout prefix="rfc" columns={RFC_TABLE_COLUMNS} showDeleteColumn />
                    <tbody>
                      {rfcPageRows.map((row) => {
                        const chain = buildInputContinuationChain(row.id, asNum(row.cartons), row.okQty, row.rejected);
                        return (
                          <React.Fragment key={row.id}>
                            <tr className={inputRowIsEdited('rfc', row) ? 'prm-row-edited' : undefined}>
                              <td className="prm-input-cell prm-input-check-cell"><input type="checkbox" checked={row.checked} onChange={(e) => updateRfcRow(row.id, { checked: e.target.checked })} disabled={!canEdit || row.status === 'completed'} /></td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.date} onChange={(e) => updateRfcRow(row.id, { date: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.batchId} onChange={(e) => updateRfcRow(row.id, { batchId: e.target.value })} /></td>
                              <td className="prm-input-cell">
                                <BottleNameCombobox
                                  value={row.bottleName}
                                  options={bottleOptions}
                                  disabled={!canEdit || row.status === 'completed'}
                                  placeholder="Search bottle"
                                  ariaLabel="Returned Stock bottle name"
                                  onChange={(bottleName) => updateRfcRow(row.id, { bottleName })}
                                  onSelect={(bottleName) => updateRfcRow(row.id, { bottleName })}
                                />
                              </td>
                              <td className="prm-input-cell">
                                <select className="prm-grid-progress-input" value={row.packType} disabled={!canEdit || row.status === 'completed'} aria-label="Returned Stock pack type" onChange={(e) => updateRfcRow(row.id, { packType: e.target.value })}>
                                  <option value="">—</option>
                                  {packTypeOptionsFor(row).map((type) => <option key={type} value={type}>{type}</option>)}
                                </select>
                              </td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.packSize} onChange={(e) => updateRfcRow(row.id, { packSize: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.cartons} onChange={(e) => updateRfcRow(row.id, { cartons: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.bottles} readOnly tabIndex={-1} title="Calculated: Pack Size × Cartons" aria-label="Returned Stock bottles" /></td>
                              <td className="prm-input-cell">
                                <CellDefectsDropdown
                                  cellKey={`rfc:${row.id}`}
                                  activeOpenKey={activeDefectCellKey}
                                  onToggleOpen={setActiveDefectCellKey}
                                  value={row.defect}
                                  onChange={(defect) => updateRfcRow(row.id, { defect })}
                                  defectGroups={defectGroups}
                                  disabled={!canEdit || row.status === 'completed'}
                                />
                              </td>
                              <td className="prm-input-cell"><input type="date" className="prm-grid-progress-input" value={row.resortingDate} onChange={(e) => updateRfcRow(row.id, { resortingDate: e.target.value })} /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.okQty} onChange={(e) => commitCartonField('okQty', e.target.value, row.rejected, row.cartons, (patch) => updateRfcRow(row.id, patch))} title="OK Qty in cartons" aria-label="Returned Stock OK Qty in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.rejected} onChange={(e) => commitCartonField('rejected', e.target.value, row.okQty, row.cartons, (patch) => updateRfcRow(row.id, patch))} title="Rejected in cartons" aria-label="Returned Stock rejected in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.balance} readOnly tabIndex={-1} title="Calculated: Cartons − (OK Qty + Rejected)" aria-label="Returned Stock balance in cartons" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={autoCartonBalanceQty(row.packSize, row.balance)} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="Returned Stock balance qty" /></td>
                              <td className="prm-input-cell"><input className="prm-grid-progress-input" value={row.remarks} onChange={(e) => updateRfcRow(row.id, { remarks: e.target.value })} /></td>
                              <td className="prm-input-cell print:hidden">
                                <InputRowDeleteButton onClick={() => { void handleDeleteInputRow('rfc', row); }} disabled={!canEdit} />
                              </td>
                            </tr>
                            {chain.map((child) => (
                              <tr key={child.key} className={['prm-continuation-row', inputContinuationIsEdited('rfc', child.key) ? 'prm-row-edited' : ''].filter(Boolean).join(' ')}>
                                <td className="prm-input-cell prm-input-check-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell" />
                                <td className="prm-input-cell">
                                  <span className="prm-continuation-date">
                                    <CornerDownRight size={10} strokeWidth={2.5} aria-hidden="true" className="prm-date-arrow" />
                                    <input type="date" className="prm-grid-progress-input" value={child.date} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { date: e.target.value })} aria-label="Returned Stock continuation date" />
                                  </span>
                                </td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.okQty > 0 ? String(child.okQty) : ''} onChange={(e) => commitCartonField('okQty', e.target.value, String(child.rejected), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="OK Qty in cartons" aria-label="Returned Stock continuation OK Qty in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.rejected > 0 ? String(child.rejected) : ''} onChange={(e) => commitCartonField('rejected', e.target.value, String(child.okQty), String(child.openingCartons), (patch) => updateInputContinuation(row.id, child.depth, child.openingCartons, { ...(patch.okQty !== undefined ? { okQty: asNum(patch.okQty) } : {}), ...(patch.rejected !== undefined ? { rejected: asNum(patch.rejected) } : {}) }))} title="Rejected in cartons" aria-label="Returned Stock continuation rejected in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={String(child.balance)} readOnly tabIndex={-1} title="Calculated: Opening Cartons − (OK Qty + Rejected)" aria-label="Returned Stock continuation balance in cartons" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={asNum(row.packSize) > 0 ? String(child.balance * asNum(row.packSize)) : ''} readOnly tabIndex={-1} title="Calculated: Balance (Cartons) × Pack Size" aria-label="Returned Stock continuation balance qty" /></td>
                                <td className="prm-input-cell"><input className="prm-grid-progress-input" value={child.remarks} onChange={(e) => updateInputContinuation(row.id, child.depth, child.openingCartons, { remarks: e.target.value })} /></td>
                                <td className="prm-input-cell print:hidden" />
                              </tr>
                            ))}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                    {rfcPageRows.length > 0 && (
                      <InputSheetTotalFooter columns={RFC_TABLE_COLUMNS} values={rfcPendingTotals} showDeleteColumn />
                    )}
                  </table>
                  </div>
                </div>
              )}

              {selectedLog?.kind !== 'report' && (statusFilter === 'completed' || statusFilter === 'all') && !activeTabLoading && !activeLoadError && (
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
