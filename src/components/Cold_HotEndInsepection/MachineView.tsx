import React, { useCallback, useMemo, useState } from 'react';

/* ═══════════════════════════════════════════════════════════════════════════
 * Public types
 * ═══════════════════════════════════════════════════════════════════════════ */

export type GobPosition = 'F' | 'M' | 'R';
export type InspectionStatus = 'idle' | 'ok' | 'warning' | 'defect';

export interface GobColumn {
  /** Front / Middle / Rear cavity position. */
  gob: GobPosition;
  /** Column heading shown above the cells, e.g. "GOB 1 - F". */
  label: string;
}

export interface GobCell {
  /** Stable identifier, e.g. "m1-s3-g2". */
  id: string;
  machineId: number;
  section: number;
  /** Zero-based index inside the machine's gob column list. */
  gobIndex: number;
  gob: GobPosition;
  /** Short cavity label, e.g. "GOB 2". */
  label: string;
  /** Mould number from the Hourly Hotend Inspection Report, e.g. "M-01". */
  mouldNo?: string;
  /** Live inspection state. `idle` keeps the cell visually clean. */
  status: InspectionStatus;
  /** Defects currently logged against this cavity. */
  defectCount: number;
  /** Optional live cavity / mould reference. */
  cavityId?: string;
  /** Defect name(s) logged against this cavity. */
  defectName?: string;
  /** Text/accent color from styleForDefectCategory(group).color. */
  defectColor?: string;
  /** Background color from styleForDefectCategory(group).bg. */
  defectBg?: string;
  /** Border/glow color from styleForDefectCategory(group).border. */
  defectBorder?: string;
  /** Defect category name from DefectGroup.group. */
  defectCategory?: string;
}

export interface SectionRow {
  id: string;
  section: number;
  label: string;
  status: InspectionStatus;
  cells: GobCell[];
}

export interface MachineConfig {
  id: number;
  name: string;
  sectionCount: number;
  gobCount: number;
  gobTypeLabel: string;
  status: InspectionStatus;
  gobColumns: GobColumn[];
  rows: SectionRow[];
}

export interface GobSelection {
  machine: MachineConfig;
  section: SectionRow;
  gob: GobCell;
}

export interface MachineViewProps {
  /**
   * Live machine data. When omitted, the default 8/10-section,
   * double/triple-gob layout is rendered.
   */
  machines?: MachineConfig[];
  /**
   * Optional map of `GobCell.id` -> mould number from the Hourly Hotend
   * Inspection Report for the selected date & hour.
   */
  mouldNumbersByGobId?: Record<string, string | undefined>;
  /** Controlled selection. Omit to let MachineView manage it internally. */
  selectedGobId?: string | null;
  onSelectGob?: (selection: GobSelection) => void;
  onSelectMachine?: (machine: MachineConfig) => void;
  onSelectSection?: (section: SectionRow, machine: MachineConfig) => void;
  /**
   * Optional Hourly Hotend Inspection Report component/section to render
   * directly below MachineView on the same page.
   */
  hourlyReportSection?: React.ReactNode;
  className?: string;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Default machine configuration
 * ═══════════════════════════════════════════════════════════════════════════ */

const GOB_COLUMNS: Record<2 | 3, GobColumn[]> = {
  2: [
    { gob: 'F', label: 'GOB 1 - F' },
    { gob: 'R', label: 'GOB 2 - R' },
  ],
  3: [
    { gob: 'F', label: 'GOB 1 - F' },
    { gob: 'M', label: 'GOB 2 - M' },
    { gob: 'R', label: 'GOB 3 - R' },
  ],
};

interface MachineDefinition {
  id: number;
  sectionCount: 8 | 10;
  gobCount: 2 | 3;
}

const MACHINE_DEFINITIONS: MachineDefinition[] = [
  { id: 1, sectionCount: 8, gobCount: 3 },
  { id: 2, sectionCount: 10, gobCount: 2 },
  { id: 3, sectionCount: 10, gobCount: 2 },
  { id: 4, sectionCount: 8, gobCount: 3 },
];

const getGobTypeLabel = (gobCount: number): string =>
  gobCount === 3 ? 'TRIPLE GOB' : 'DOUBLE GOB';

const buildMachineConfig = (definition: MachineDefinition): MachineConfig => {
  const gobColumns = GOB_COLUMNS[definition.gobCount];

  const rows: SectionRow[] = Array.from({ length: definition.sectionCount }, (_, rowIndex) => {
    const section = rowIndex + 1;
    const cells: GobCell[] = gobColumns.map((column, gobIndex) => ({
      id: `m${definition.id}-s${section}-g${gobIndex + 1}`,
      machineId: definition.id,
      section,
      gobIndex,
      gob: column.gob,
      label: `GOB ${gobIndex + 1}`,
      mouldNo: '',
      status: 'idle',
      defectCount: 0,
    }));

    return {
      id: `m${definition.id}-s${section}`,
      section,
      label: `SECTION ${section}`,
      status: 'idle',
      cells,
    };
  });

  return {
    id: definition.id,
    name: `MACHINE ${definition.id}`,
    sectionCount: definition.sectionCount,
    gobCount: definition.gobCount,
    gobTypeLabel: getGobTypeLabel(definition.gobCount),
    status: 'idle',
    gobColumns,
    rows,
  };
};

export const DEFAULT_MACHINE_CONFIGS: MachineConfig[] =
  MACHINE_DEFINITIONS.map(buildMachineConfig);

/* ═══════════════════════════════════════════════════════════════════════════
 * Machine column & gob grid
 * ═══════════════════════════════════════════════════════════════════════════ */

const DEFECT_BLINK_CSS = `
  @keyframes mv-defect-pulse {
    0%, 100% {
      background-color: var(--defect-bg, #fee2e2);
      border-color: var(--defect-border, #ef4444);
      box-shadow: 0 0 0 0 transparent;
    }
    50% {
      background-color: var(--defect-border, #fecdd3);
      border-color: var(--defect-color, #be123c);
      box-shadow: 0 0 0 2px var(--defect-border, #fecdd3), 0 0 8px var(--defect-border, #fecdd3);
    }
  }
  .mv-gob-defect-blink {
    background-color: var(--defect-bg, #fee2e2);
    border-color: var(--defect-border, #ef4444);
    color: var(--defect-color, #b91c1c);
    animation: mv-defect-pulse 1.25s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .mv-gob-defect-blink {
      animation: none;
      border-color: var(--defect-color, var(--defect-border, #ef4444));
      box-shadow: 0 0 0 1px var(--defect-border, #ef4444);
    }
  }
`;

const DEFAULT_FALLBACK_DEFECT_COLORS = {
  bg: '#fee2e2',
  color: '#b91c1c',
  border: '#ef4444',
} as const;

const hasActiveDefect = (cell: GobCell): boolean =>
  cell.defectCount > 0 || Boolean(cell.defectName?.trim());

const getDefectDisplayText = (cell: GobCell): string => {
  const trimmed = cell.defectName?.trim();
  if (trimmed) return trimmed;
  if (cell.defectCategory?.trim()) return cell.defectCategory.trim();
  if (cell.defectCount > 0) {
    return `${cell.defectCount} Defect${cell.defectCount === 1 ? '' : 's'}`;
  }
  return 'Defect';
};

const getGobCellClasses = (cell: GobCell, selected: boolean): string => {
  if (hasActiveDefect(cell)) {
    return selected
      ? 'mv-gob-defect-blink ring-2 ring-blue-500 ring-offset-1'
      : 'mv-gob-defect-blink hover:brightness-95';
  }
  if (selected) {
    return 'border-blue-600 bg-blue-600 text-white ring-2 ring-blue-200 shadow-sm';
  }
  if (cell.status === 'defect') {
    return 'border-rose-400 bg-rose-50 text-rose-700 hover:border-rose-500';
  }
  if (cell.status === 'warning') {
    return 'border-amber-400 bg-amber-50 text-amber-800 hover:border-amber-500';
  }
  if (cell.status === 'ok') {
    return 'border-emerald-400 bg-emerald-50/70 text-emerald-700 hover:border-emerald-500';
  }
  return 'border-blue-300/80 bg-white text-slate-700 hover:border-blue-500 hover:bg-blue-50/60';
};

const getMachineGridColumns = (gobCount: number): string =>
  `var(--sec-col) repeat(${gobCount}, minmax(0, 1fr))`;

const GobPairBox: React.FC<{
  machineName: string;
  cell: GobCell;
  mouldNo?: string;
  selected: boolean;
  onSelect: () => void;
}> = ({ machineName, cell, mouldNo, selected, onSelect }) => {
  const resolvedMouldNo = (mouldNo ?? cell.mouldNo ?? '').trim();
  const isDefect = hasActiveDefect(cell);
  const defectText = isDefect ? getDefectDisplayText(cell) : '';

  const baseLabel = `${machineName} · SECTION ${cell.section} · ${cell.label} (${cell.gob})${
    resolvedMouldNo ? ` · Mould ${resolvedMouldNo}` : ''
  }${cell.cavityId ? ` · Cavity ${cell.cavityId}` : ''}`;

  const defectDetails = isDefect
    ? `${defectText}${cell.defectCount > 0 ? ` (${cell.defectCount})` : ''}`
    : '';

  const tooltipLabel = defectDetails ? `${baseLabel} - ${defectDetails}` : baseLabel;

  const defectStyle = isDefect
    ? ({
        '--defect-bg': cell.defectBg || DEFAULT_FALLBACK_DEFECT_COLORS.bg,
        '--defect-border': cell.defectBorder || DEFAULT_FALLBACK_DEFECT_COLORS.border,
        '--defect-color': cell.defectColor || DEFAULT_FALLBACK_DEFECT_COLORS.color,
        color: cell.defectColor || DEFAULT_FALLBACK_DEFECT_COLORS.color,
      } as React.CSSProperties)
    : undefined;

  return (
    <div className="flex min-h-10 w-full min-w-0 items-stretch sm:min-h-11 lg:min-h-[clamp(40px,4.8vh,54px)]">
      {/* Small mould number box on the left side */}
      <div
        title={resolvedMouldNo ? `Mould No: ${resolvedMouldNo}` : 'Mould No from Hourly Hotend Inspection'}
        className={`flex w-7 shrink-0 items-center justify-center rounded-l-sm border border-r-0 border-blue-300/90 px-0.5 text-[9px] font-bold tabular-nums sm:w-10 sm:px-1 sm:text-[10px] xl:w-11 xl:text-[11px] ${
          resolvedMouldNo
            ? 'bg-blue-100/75 text-[#1e3a5f]'
            : 'bg-blue-50/65 text-slate-400'
        }`}
      >
        <span className="truncate">{resolvedMouldNo || '-'}</span>
      </div>

      {/* Inspection / full defect name box */}
      <button
        type="button"
        onClick={onSelect}
        aria-label={tooltipLabel}
        aria-pressed={selected}
        title={tooltipLabel}
        style={defectStyle}
        className={`relative flex min-w-0 flex-1 items-center justify-center rounded-r-sm border px-1 py-1 text-center text-[9px] font-bold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 sm:px-1.5 sm:text-[10px] xl:text-[11px] ${getGobCellClasses(
          cell,
          selected,
        )}`}
      >
        {isDefect ? (
          <span className="line-clamp-2 wrap-break-word">{defectText}</span>
        ) : selected ? (
          <span>{cell.gob}</span>
        ) : null}
      </button>
    </div>
  );
};

const BottleConveyorBracket: React.FC<{ gobCount: number }> = ({ gobCount }) => (
  <div
    className="mt-3 grid gap-1.5 xl:gap-2"
    style={{ gridTemplateColumns: getMachineGridColumns(gobCount) }}
  >
    <span aria-hidden="true" />
    <div style={{ gridColumn: `2 / span ${gobCount}` }} className="flex flex-col items-center">
      <div className="h-3.5 w-full rounded-b-sm border-x-[1.5px] border-b-[1.5px] border-blue-400/75" />
      <span className="mt-1 text-[9px] font-bold uppercase tracking-widest text-[#1e3a5f] xl:text-[10px]">
        BOTTLE CONVEYOR
      </span>
    </div>
  </div>
);

const MachineCard: React.FC<{
  machine: MachineConfig;
  mouldNumbersByGobId?: Record<string, string | undefined>;
  selectedGobId: string | null;
  activeMachineId: number | null;
  activeSectionId: string | null;
  onMachineClick: (machine: MachineConfig) => void;
  onSectionClick: (section: SectionRow, machine: MachineConfig) => void;
  onGobClick: (selection: GobSelection) => void;
}> = ({
  machine,
  mouldNumbersByGobId,
  selectedGobId,
  activeMachineId,
  activeSectionId,
  onMachineClick,
  onSectionClick,
  onGobClick,
}) => {
  const isMachineActive = activeMachineId === machine.id;
  const gridTemplateColumns = getMachineGridColumns(machine.gobCount);

  return (
    <div className="flex w-full min-w-0 flex-col [--sec-col:24px] sm:[--sec-col:30px] xl:[--sec-col:34px]">
      <div
        className={`flex w-full min-w-0 flex-col overflow-hidden rounded-xl border transition-colors ${
          isMachineActive
            ? 'border-blue-400 bg-blue-50/20 shadow-sm'
            : 'border-blue-200/90 bg-white shadow-sm'
        }`}
      >
        {/* Blue-themed Machine Header */}
        <button
          type="button"
          onClick={() => onMachineClick(machine)}
          aria-pressed={isMachineActive}
          className={`flex flex-col items-center border-b px-2 py-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 sm:px-3 ${
            isMachineActive
              ? 'border-blue-300 bg-blue-100/80'
              : 'border-blue-200/80 bg-[#dbeafe]/75 hover:bg-[#dbeafe]'
          }`}
        >
          <span
            className={`text-[13px] font-extrabold uppercase tracking-[0.06em] sm:text-sm sm:tracking-[0.08em] xl:text-base ${
              isMachineActive ? 'text-blue-800' : 'text-[#1e3a5f]'
            }`}
          >
            {machine.name}
          </span>
          <span className="mt-0.5 text-[8.5px] font-bold uppercase tracking-[0.03em] text-blue-900/75 sm:text-[9px] sm:tracking-[0.04em] xl:text-[10px]">
            ({machine.sectionCount} SECTIONS | {machine.gobCount} GOBS - {machine.gobTypeLabel})
          </span>
        </button>

        {/* Safety-net horizontal scroll for ultra-narrow viewports (<340px) */}
        <div className="overflow-x-auto [@media(min-width:340px)]:overflow-x-visible">
          <div className="min-w-75 p-2 sm:min-w-0 sm:p-3 xl:p-4">
            {/* GOB Column Headers */}
            <div className="mb-2 grid gap-1 sm:gap-1.5 xl:gap-2" style={{ gridTemplateColumns }}>
              <span aria-hidden="true" />
              {machine.gobColumns.map((col) => (
                <div
                  key={`${machine.id}-${col.gob}`}
                  className="truncate rounded-sm border border-blue-200/80 bg-[#eff6ff] px-0.5 py-1 text-center text-[8.5px] font-bold uppercase tracking-tight text-[#1e3a5f] sm:px-1 sm:text-[9px] xl:text-[10px] xl:tracking-[0.04em]"
                  title={col.label}
                >
                  {col.label}
                </div>
              ))}
            </div>

            {/* Section Rows (plain section numbers 1, 2, 3...) */}
            <div className="space-y-1 sm:space-y-1.5 xl:space-y-2">
              {machine.rows.map((row) => {
                const isSectionActive = activeSectionId === row.id;
                return (
                  <div
                    key={row.id}
                    className={`grid items-center gap-1 rounded-md px-0.5 py-0.5 sm:gap-1.5 xl:gap-2 ${
                      isSectionActive ? 'bg-blue-50/80' : 'hover:bg-blue-50/35'
                    }`}
                    style={{ gridTemplateColumns }}
                  >
                    <button
                      type="button"
                      onClick={() => onSectionClick(row, machine)}
                      aria-pressed={isSectionActive}
                      title={`Section ${row.section} on ${machine.name}`}
                      className={`flex min-h-10 w-full items-center justify-center rounded text-[11px] font-bold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 sm:min-h-11 sm:text-[12px] lg:min-h-[clamp(40px,4.8vh,54px)] xl:text-[13px] ${
                        isSectionActive
                          ? 'bg-blue-600 text-white'
                          : 'text-[#1e3a5f] hover:bg-blue-100/70 hover:text-blue-800'
                      }`}
                    >
                      {row.section}
                    </button>

                    {row.cells.map((cell) => (
                      <GobPairBox
                        key={cell.id}
                        machineName={machine.name}
                        cell={cell}
                        mouldNo={mouldNumbersByGobId?.[cell.id]}
                        selected={selectedGobId === cell.id}
                        onSelect={() => onGobClick({ machine, section: row, gob: cell })}
                      />
                    ))}
                  </div>
                );
              })}
            </div>

            <BottleConveyorBracket gobCount={machine.gobCount} />
          </div>
        </div>
      </div>
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════════════════
 * MachineView
 * ═══════════════════════════════════════════════════════════════════════════ */

export const MachineView: React.FC<MachineViewProps> = ({
  machines,
  mouldNumbersByGobId,
  selectedGobId,
  onSelectGob,
  onSelectMachine,
  onSelectSection,
  hourlyReportSection,
  className = '',
}) => {
  const machineConfigs = useMemo<MachineConfig[]>(
    () => machines ?? DEFAULT_MACHINE_CONFIGS,
    [machines],
  );

  const machineById = useMemo(() => {
    const map = new Map<number, MachineConfig>();
    for (const m of machineConfigs) {
      map.set(m.id, m);
    }
    return map;
  }, [machineConfigs]);

  const [internalSelectedGobId, setInternalSelectedGobId] = useState<string | null>(null);
  const [activeMachineId, setActiveMachineId] = useState<number | null>(null);
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);

  const resolvedSelectedGobId =
    selectedGobId !== undefined ? selectedGobId : internalSelectedGobId;

  const selectedSummary = useMemo(() => {
    if (!resolvedSelectedGobId) return null;
    for (const machine of machineConfigs) {
      for (const row of machine.rows) {
        const cell = row.cells.find((item) => item.id === resolvedSelectedGobId);
        if (cell) {
          const mould = (mouldNumbersByGobId?.[cell.id] ?? cell.mouldNo ?? '').trim();
          const defectInfo = hasActiveDefect(cell) ? ` · ${getDefectDisplayText(cell)}` : '';
          return `${machine.name} · Section ${row.section} · ${cell.label} (${cell.gob})${
            mould ? ` · Mould ${mould}` : ''
          }${defectInfo}`;
        }
      }
    }
    return null;
  }, [machineConfigs, mouldNumbersByGobId, resolvedSelectedGobId]);

  const handleGobClick = useCallback(
    (selection: GobSelection) => {
      if (selectedGobId === undefined) {
        setInternalSelectedGobId(selection.gob.id);
      }
      setActiveMachineId(selection.machine.id);
      setActiveSectionId(selection.section.id);
      onSelectGob?.(selection);
    },
    [onSelectGob, selectedGobId],
  );

  const handleMachineClick = useCallback(
    (machine: MachineConfig) => {
      setActiveMachineId((prev) => (prev === machine.id ? null : machine.id));
      onSelectMachine?.(machine);
    },
    [onSelectMachine],
  );

  const handleSectionClick = useCallback(
    (section: SectionRow, machine: MachineConfig) => {
      setActiveMachineId(machine.id);
      setActiveSectionId((prev) => (prev === section.id ? null : section.id));
      onSelectSection?.(section, machine);
    },
    [onSelectSection],
  );

  const machine1 = machineById.get(1);
  const machine2 = machineById.get(2);
  const machine3 = machineById.get(3);
  const machine4 = machineById.get(4);
  const extraMachines = machineConfigs.filter((m) => ![1, 2, 3, 4].includes(m.id));

  const renderCard = (machine: MachineConfig) => (
    <MachineCard
      key={machine.id}
      machine={machine}
      mouldNumbersByGobId={mouldNumbersByGobId}
      selectedGobId={resolvedSelectedGobId}
      activeMachineId={activeMachineId}
      activeSectionId={activeSectionId}
      onMachineClick={handleMachineClick}
      onSectionClick={handleSectionClick}
      onGobClick={handleGobClick}
    />
  );

  return (
    <div className={`flex w-full flex-col gap-3 sm:gap-4 ${className}`}>
      <style>{DEFECT_BLINK_CSS}</style>
      {selectedSummary && (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/80 px-3 py-2 text-[12px] font-semibold text-[#1e3a5f] sm:px-4 sm:py-2.5 sm:text-[13px]">
          <span className="truncate pr-3">Selected: {selectedSummary}</span>
          <button
            type="button"
            onClick={() => {
              if (selectedGobId === undefined) setInternalSelectedGobId(null);
              setActiveSectionId(null);
            }}
            className="shrink-0 text-[11px] font-bold text-blue-700 hover:underline"
          >
            Clear
          </button>
        </div>
      )}

      <div className="w-full rounded-lg border border-blue-200/80 bg-white p-2 shadow-sm sm:rounded-xl sm:p-4 lg:p-6 xl:p-7">
        {/* Responsive machine grid:
            - <md: single column, logical order M1, M2, M3, M4
            - md to <lg: clean 2-column grid (equal widths)
            - lg+: preserve desktop layout (M1 left, gap, M4 right on top row; M2+M3 paired below) */}
        <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-2 md:gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(80px,0.4fr)_minmax(0,1fr)] lg:gap-5 xl:gap-8">
          <div className="order-1 w-full min-w-0 lg:order-1 lg:col-start-1 lg:row-start-1">{machine1 && renderCard(machine1)}</div>
          <div aria-hidden="true" className="hidden lg:order-2 lg:col-start-2 lg:row-start-1 lg:block" />
          <div className="order-4 w-full min-w-0 md:order-4 lg:order-3 lg:col-start-3 lg:row-start-1">{machine4 && renderCard(machine4)}</div>

          <div className="order-2 w-full min-w-0 md:order-2 lg:order-4 lg:col-span-3 lg:row-start-2 lg:mt-0">
            {(machine2 || machine3) && (
              <div className="mt-0 flex w-full flex-col items-stretch justify-center gap-3 md:contents lg:mt-1 lg:flex lg:flex-row lg:items-start lg:gap-1 xl:gap-1.5">
                {machine2 && (
                  <div className="order-2 w-full min-w-0 md:order-2 lg:order-0 lg:w-[45%] xl:w-[44%]">
                    {renderCard(machine2)}
                  </div>
                )}
                {machine3 && (
                  <div className="order-3 w-full min-w-0 md:order-3 lg:order-0 lg:w-[45%] xl:w-[44%]">
                    {renderCard(machine3)}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {extraMachines.length > 0 && (
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
            {extraMachines.map(renderCard)}
          </div>
        )}
      </div>

      {/* Hourly Hotend Inspection Report: compact/secondary below the main Machine View */}
      {hourlyReportSection && (
        <section
          aria-label="Hourly Hotend Inspection Report"
          className="w-full rounded-lg border border-slate-200 bg-white shadow-sm sm:rounded-xl"
        >
          <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-3 py-2 sm:px-4 sm:py-2.5">
            <div className="min-w-0">
              <h4 className="text-[11px] font-extrabold uppercase tracking-widest text-[#1e3a5f]">Hourly Hotend Inspection Report</h4>
              <p className="mt-0.5 text-[10px] text-slate-500">Compact inspection log (scroll to view more rows)</p>
            </div>
            <span className="shrink-0 rounded border border-slate-200 bg-white px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.06em] text-slate-500">Secondary</span>
          </div>
          <div className="overflow-x-auto p-1.5 sm:p-3">
            {hourlyReportSection}
          </div>
        </section>
      )}
    </div>
  );
};

export default MachineView;