import React, { useCallback, useMemo, useState } from 'react';

/* ═══════════════════════════════════════════════════════════════════════════
 * Public types
 * ═══════════════════════════════════════════════════════════════════════════ */

export type GobPosition = 'F' | 'M' | 'R';
export type InspectionStatus = 'idle' | 'ok' | 'warning' | 'defect';

export interface GobColumn {
  /** Front / Middle / Rear cavity position. */
  gob: GobPosition;
  /** Column heading shown above the cells (Front / Middle / Rear). */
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
  /** Short cavity label, e.g. "Gob 1". */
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

const GOB_FULL_LABEL: Record<GobPosition, string> = {
  F: 'Front',
  M: 'Middle',
  R: 'Rear',
};

const GOB_COLUMNS: Record<2 | 3, GobColumn[]> = {
  2: [
    { gob: 'F', label: GOB_FULL_LABEL.F },
    { gob: 'R', label: GOB_FULL_LABEL.R },
  ],
  3: [
    { gob: 'F', label: GOB_FULL_LABEL.F },
    { gob: 'M', label: GOB_FULL_LABEL.M },
    { gob: 'R', label: GOB_FULL_LABEL.R },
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
      label: `Gob ${gobIndex + 1}`,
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
      ? 'mv-gob-defect-blink ring-2 ring-inset ring-blue-500'
      : 'mv-gob-defect-blink hover:brightness-[0.98]';
  }
  if (selected) {
    return 'bg-blue-600 text-white shadow-[inset_0_0_0_1px_rgba(37,99,235,1)]';
  }
  if (cell.status === 'defect') {
    return 'bg-rose-50 text-rose-700 hover:bg-rose-100/70';
  }
  if (cell.status === 'warning') {
    return 'bg-amber-50 text-amber-800 hover:bg-amber-100/70';
  }
  if (cell.status === 'ok') {
    return 'bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100/60';
  }
  return 'bg-white text-slate-600 hover:bg-blue-50/70 hover:text-blue-800';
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

  const baseLabel = `${machineName} · SECTION ${cell.section} · ${cell.label} (${GOB_FULL_LABEL[cell.gob]})${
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
    <div className="flex min-h-9.5full min-w-0 items-stretch overflow-hidden rounded-md border border-blue-200/90 bg-white sm:min-h-10.5 xl:min-h-11">
      {/* Small mould number box on the left side */}
      <div
        title={resolvedMouldNo ? `Mould No: ${resolvedMouldNo}` : 'Mould No from Hourly Hotend Inspection'}
        className={`flex w-8 shrink-0 items-center justify-center border-r border-blue-200/90 px-0.5 text-center text-[9px] font-bold tabular-nums sm:w-9 sm:px-1 sm:text-[10px] xl:w-10 xl:text-[11px] ${
          resolvedMouldNo
            ? 'bg-blue-100/75 text-[#1e3a5f]'
            : 'bg-blue-50/65 text-slate-400'
        }`}
      >
        <span className="truncate leading-none">{resolvedMouldNo || '-'}</span>
      </div>

      {/* Inspection / full defect name box */}
      <button
        type="button"
        onClick={onSelect}
        aria-label={tooltipLabel}
        aria-pressed={selected}
        title={tooltipLabel}
        style={defectStyle}
        className={`relative flex min-w-0 flex-1 items-center justify-center border-0 px-1 py-1 text-center text-[9px] font-bold leading-tight transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400 sm:px-1.5 sm:text-[10px] xl:text-[11px] ${getGobCellClasses(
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
    className="mt-3 grid gap-1.5 sm:mt-3.5 sm:gap-2 xl:mt-4"
    style={{ gridTemplateColumns: getMachineGridColumns(gobCount) }}
  >
    <span aria-hidden="true" />
    <div style={{ gridColumn: `2 / span ${gobCount}` }} className="flex flex-col items-center">
      <div className="h-3.5 w-full rounded-b-md border-x-[1.5px] border-b-[1.5px] border-blue-400/70 bg-linear-to-b from-blue-50/20 to-blue-100/20" />
      <span className="mt-1.5 text-[9px] font-bold uppercase tracking-[0.18em] text-[#1e3a5f]/90 xl:text-[10px]">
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
    <div className="flex h-full w-full min-w-0 flex-col [--sec-col:26px] sm:[--sec-col:30px] xl:[--sec-col:34px]">
      <div
        className={`flex h-full w-full min-w-0 flex-col overflow-hidden rounded-xl border transition-all duration-150 ${
          isMachineActive
            ? 'border-blue-400 bg-white shadow-[0_0_0_1px_rgba(96,165,250,0.35),0_8px_20px_rgba(59,130,246,0.08)]'
            : 'border-blue-200/90 bg-white shadow-sm hover:border-blue-300/90'
        }`}
      >
        {/* Blue-themed Machine Header */}
        <button
          type="button"
          onClick={() => onMachineClick(machine)}
          aria-pressed={isMachineActive}
          className={`flex min-h-14.5 flex-col items-center justify-center border-b px-3 py-2.5 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400 sm:min-h-15.5 sm:px-4 ${
            isMachineActive
              ? 'border-blue-300 bg-linear-to-b from-blue-100 to-blue-50/80'
              : 'border-blue-200/80 bg-linear-to-b from-blue-100/90 to-blue-50/70 hover:from-blue-100 hover:to-blue-50'
          }`}
        >
          <span
            className={`text-[13px] font-extrabold uppercase tracking-[0.08em] sm:text-sm xl:text-[15px] ${
              isMachineActive ? 'text-blue-800' : 'text-[#1e3a5f]'
            }`}
          >
            {machine.name}
          </span>
        </button>

        {/* Safety-net horizontal scroll for ultra-narrow viewports (<340px) */}
        <div className="flex-1 overflow-x-auto [@media(min-width:340px)]:overflow-x-visible">
          <div className="flex min-w-76 flex-col p-2.5 sm:min-w-0 sm:p-3.5 xl:p-4">
            {/* GOB Column Headers */}
            <div className="mb-2 grid items-stretch gap-1.5 sm:gap-2" style={{ gridTemplateColumns }}>
              <span aria-hidden="true" />
              {machine.gobColumns.map((col) => (
                <div
                  key={`${machine.id}-${col.gob}`}
                  className="flex min-h-7 items-center justify-center truncate rounded-md border border-blue-200/80 bg-linear-to-b from-[#eff6ff] to-[#e6f0ff] px-1 py-1 text-center text-[8.5px] font-bold uppercase tracking-tight text-[#1e3a5f] shadow-[inset_0_1px_0_rgba(255,255,255,0.8)] sm:text-[9px] xl:min-h-7.5 xl:text-[10px] xl:tracking-[0.04em]"
                  title={col.label}
                >
                  {col.label}
                </div>
              ))}
            </div>

            {/* Section Rows (plain section numbers 1, 2, 3...) */}
            <div className="space-y-1.5 sm:space-y-2">
              {machine.rows.map((row) => {
                const isSectionActive = activeSectionId === row.id;
                return (
                  <div
                    key={row.id}
                    className={`grid items-center gap-1.5 rounded-lg px-0.5 py-0.5 transition-colors sm:gap-2 ${
                      isSectionActive ? 'bg-blue-50/90' : 'hover:bg-blue-50/40'
                    }`}
                    style={{ gridTemplateColumns }}
                  >
                    <button
                      type="button"
                      onClick={() => onSectionClick(row, machine)}
                      aria-pressed={isSectionActive}
                      title={`Section ${row.section} on ${machine.name}`}
                      className={`flex min-h-9.5 w-full items-center justify-center rounded-md border text-[11px] font-bold tabular-nums transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 sm:min-h-10.5 sm:text-[12px] xl:min-h-11 xl:text-[13px] ${
                        isSectionActive
                          ? 'border-blue-600 bg-blue-600 text-white shadow-sm'
                          : 'border-transparent bg-transparent text-[#1e3a5f] hover:border-blue-200/80 hover:bg-blue-100/60 hover:text-blue-800'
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

            <div className="mt-auto">
              <BottleConveyorBracket gobCount={machine.gobCount} />
            </div>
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
          return `${machine.name} · Section ${row.section} · ${cell.label} (${GOB_FULL_LABEL[cell.gob]})${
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

      <div className="w-full rounded-lg border border-blue-200/80 bg-white p-2.5 shadow-sm sm:rounded-xl sm:p-4 lg:p-5 xl:p-6">
        {/* Balanced 2x2 machine layout: Machine 1 & 4 on top, Machine 2 & 3 below */}
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 md:gap-4 xl:gap-5 items-stretch">
          <div className="min-w-0 md:order-1">{machine1 && renderCard(machine1)}</div>
          <div className="min-w-0 md:order-3">{machine2 && renderCard(machine2)}</div>
          <div className="min-w-0 md:order-4">{machine3 && renderCard(machine3)}</div>
          <div className="min-w-0 md:order-2">{machine4 && renderCard(machine4)}</div>
        </div>

        {extraMachines.length > 0 && (
          <div className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2 md:gap-4 lg:grid-cols-4 lg:gap-4 xl:gap-5">
            {extraMachines.map((m) => (
              <div key={m.id} className="min-w-0">{renderCard(m)}</div>
            ))}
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