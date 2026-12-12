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
  /** Controlled selection. Omit to let MachineView manage it internally. */
  selectedGobId?: string | null;
  onSelectGob?: (selection: GobSelection) => void;
  onSelectMachine?: (machine: MachineConfig) => void;
  onSelectSection?: (section: SectionRow, machine: MachineConfig) => void;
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
 * Melting furnace & forehearth schematic
 * ═══════════════════════════════════════════════════════════════════════════ */

interface FlowBranch {
  id: string;
  machineId: number;
  label: string;
  /** Path used when all 4 machines sit side-by-side (`lg+`), where staggered branches continue into connector stems. */
  dDesktop: string;
  /** Standalone path with terminal arrowhead for narrower screens where machines wrap. */
  dCompact: string;
  labelX: number;
  labelY: number;
  labelAnchor: 'start' | 'middle' | 'end';
  chevrons: string[];
  isLowerBranch: boolean;
}

const FLOW_BRANCHES: FlowBranch[] = [
  {
    id: 'forehearth-1',
    machineId: 1,
    label: 'FOREHEARTH 1',
    dDesktop: 'M485 34 H146 V140',
    dCompact: 'M485 34 H146 V140',
    labelX: 315,
    labelY: 23,
    labelAnchor: 'middle',
    chevrons: ['M404 29 L394 34 L404 39', 'M238 29 L228 34 L238 39', 'M141 85 L146 94 L151 85'],
    isLowerBranch: false,
  },
  {
    id: 'forehearth-2',
    machineId: 2,
    label: 'FOREHEARTH 2',
    dDesktop: 'M485 74 H448 V150',
    dCompact: 'M485 74 H448 V140',
    labelX: 438,
    labelY: 64,
    labelAnchor: 'end',
    chevrons: ['M472 69 L462 74 L472 79', 'M443 108 L448 117 L453 108'],
    isLowerBranch: true,
  },
  {
    id: 'forehearth-3',
    machineId: 3,
    label: 'FOREHEARTH 3',
    dDesktop: 'M715 74 H752 V150',
    dCompact: 'M715 74 H752 V140',
    labelX: 762,
    labelY: 64,
    labelAnchor: 'start',
    chevrons: ['M728 69 L738 74 L728 79', 'M747 108 L752 117 L757 108'],
    isLowerBranch: true,
  },
  {
    id: 'forehearth-4',
    machineId: 4,
    label: 'FOREHEARTH 4',
    dDesktop: 'M715 34 H1054 V140',
    dCompact: 'M715 34 H1054 V140',
    labelX: 885,
    labelY: 23,
    labelAnchor: 'middle',
    chevrons: ['M796 29 L806 34 L796 39', 'M962 29 L972 34 L962 39', 'M1049 85 L1054 94 L1059 85'],
    isLowerBranch: false,
  },
];

const ForehearthSchematic: React.FC<{ activeMachineId: number | null }> = ({ activeMachineId }) => {
  return (
    <div className="w-full overflow-x-auto lg:overflow-visible">
      <svg
        viewBox="0 0 1200 150"
        role="img"
        aria-label="Melting furnace feeding Forehearth 1 to 4 into Machines 1 to 4"
        className="block h-auto w-full min-w-[720px] select-none lg:min-w-0"
      >
        <defs>
          <pattern
            id="furnace-hatch"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="8" stroke="#94a3b8" strokeWidth="1.3" />
          </pattern>
          <marker
            id="fh-arrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0 0 L8 4 L0 8 Z" fill="#1e3a5f" />
          </marker>
          <marker
            id="fh-arrow-active"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0 0 L8 4 L0 8 Z" fill="#2563eb" />
          </marker>
          <marker
            id="fh-block-arrow"
            viewBox="0 0 12 12"
            refX="9"
            refY="6"
            markerWidth="7.5"
            markerHeight="7.5"
            orient="auto"
          >
            <path d="M1 1 L11 6 L1 11 L4 6 Z" fill="#1e3a5f" />
          </marker>
          <marker
            id="fh-block-arrow-active"
            viewBox="0 0 12 12"
            refX="9"
            refY="6"
            markerWidth="7.5"
            markerHeight="7.5"
            orient="auto"
          >
            <path d="M1 1 L11 6 L1 11 L4 6 Z" fill="#2563eb" />
          </marker>
        </defs>

        {/* Forehearth channels */}
        {FLOW_BRANCHES.map((branch) => {
          const isActive = activeMachineId === branch.machineId;
          const strokeColor = isActive ? '#2563eb' : '#1e3a5f';
          const strokeWidth = isActive ? 2.6 : 2;
          const arrowId = branch.isLowerBranch
            ? isActive
              ? 'fh-block-arrow-active'
              : 'fh-block-arrow'
            : isActive
              ? 'fh-arrow-active'
              : 'fh-arrow';

          return (
            <g key={branch.id}>
              {branch.isLowerBranch ? (
                <>
                  {/* Compact viewports (< lg): standalone arrowhead inside SVG */}
                  <path
                    d={branch.dCompact}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={strokeWidth}
                    strokeLinecap="square"
                    strokeLinejoin="miter"
                    markerEnd={`url(#${arrowId})`}
                    className="lg:hidden"
                  />
                  {/* Desktop 4-column layout (lg+): extends to bottom edge to meet drop stem */}
                  <path
                    d={branch.dDesktop}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={strokeWidth}
                    strokeLinecap="square"
                    strokeLinejoin="miter"
                    className="hidden lg:block"
                  />
                </>
              ) : (
                <path
                  d={branch.dDesktop}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={strokeWidth}
                  strokeLinecap="square"
                  strokeLinejoin="miter"
                  markerEnd={`url(#${arrowId})`}
                />
              )}

              {branch.chevrons.map((chevronD, idx) => (
                <path
                  key={`${branch.id}-c-${idx}`}
                  d={chevronD}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ))}

              <text
                x={branch.labelX}
                y={branch.labelY}
                textAnchor={branch.labelAnchor}
                fontSize="11.5"
                fontWeight="800"
                letterSpacing="0.8"
                fill={strokeColor}
              >
                {branch.label}
              </text>
            </g>
          );
        })}

        {/* Melting Furnace */}
        <g>
          <rect
            x="485"
            y="8"
            width="230"
            height="84"
            fill="#ffffff"
            stroke="#1e3a5f"
            strokeWidth="2"
          />
          <rect x="485" y="8" width="230" height="84" fill="url(#furnace-hatch)" opacity="0.45" />
          <rect
            x="493"
            y="15"
            width="214"
            height="70"
            fill="#ffffff"
            stroke="#1e3a5f"
            strokeWidth="1.4"
          />
          <text
            x="600"
            y="55"
            textAnchor="middle"
            fontSize="15.5"
            fontWeight="800"
            letterSpacing="1.2"
            fill="#1e3a5f"
          >
            MELTING FURNACE
          </text>
        </g>
      </svg>
    </div>
  );
};

/** Vertical forehearth extension connecting Forehearth 2 & 3 down to staggered Machines 2 & 3 on lg+ screens. */
const ForehearthDropConnector: React.FC<{ active: boolean }> = ({ active }) => {
  const strokeColor = active ? '#2563eb' : '#1e3a5f';
  return (
    <div className="-mt-px hidden justify-center lg:flex" aria-hidden="true">
      <svg viewBox="0 0 18 34" className="block h-6 w-4.5 xl:h-8">
        <line
          x1="9"
          y1="0"
          x2="9"
          y2="25"
          stroke={strokeColor}
          strokeWidth={active ? 2.6 : 2}
          strokeLinecap="square"
        />
        <path d="M3 19 L9 31 L15 19 L9 24 Z" fill={strokeColor} />
      </svg>
    </div>
  );
};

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

const getGobCellClasses = (cell: GobCell, selected: boolean): string => {
  if (hasActiveDefect(cell)) {
    return selected
      ? 'mv-gob-defect-blink ring-2 ring-blue-500 ring-offset-1'
      : 'mv-gob-defect-blink hover:brightness-95';
  }
  if (selected) {
    return 'border-[#1e3a5f] bg-[#1e3a5f] text-white ring-2 ring-blue-200';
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
  return 'border-[#334e68] bg-white text-slate-700 hover:border-blue-500 hover:bg-blue-50/50';
};

const getMachineGridColumns = (gobCount: number): string =>
  `var(--sec-col) repeat(${gobCount}, minmax(0, 1fr))`;

const GobCellBox: React.FC<{
  machineName: string;
  cell: GobCell;
  selected: boolean;
  onSelect: () => void;
}> = ({ machineName, cell, selected, onSelect }) => {
  const isDefect = hasActiveDefect(cell);
  const defectName = cell.defectName?.trim();
  const baseLabel = `${machineName} · SECTION ${cell.section} · ${cell.label} (${cell.gob})${
    cell.cavityId ? ` · Cavity ${cell.cavityId}` : ''
  }`;
  const defectDetails = defectName
    ? `${defectName}${cell.defectCount > 0 ? ` (${cell.defectCount})` : ''}`
    : cell.defectCount > 0
      ? `${cell.defectCount} defect${cell.defectCount === 1 ? '' : 's'}`
      : '';
  const tooltipLabel = defectDetails ? `${baseLabel} — ${defectDetails}` : baseLabel;

  const defectStyle = isDefect
    ? ({
        '--defect-bg': cell.defectBg || DEFAULT_FALLBACK_DEFECT_COLORS.bg,
        '--defect-border': cell.defectBorder || DEFAULT_FALLBACK_DEFECT_COLORS.border,
        '--defect-color': cell.defectColor || DEFAULT_FALLBACK_DEFECT_COLORS.color,
        color: cell.defectColor || DEFAULT_FALLBACK_DEFECT_COLORS.color,
      } as React.CSSProperties)
    : undefined;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-label={tooltipLabel}
      aria-pressed={selected}
      title={tooltipLabel}
      style={defectStyle}
      className={`relative flex h-8 w-full min-w-0 items-center justify-center rounded-xs border text-[10px] font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 lg:h-[clamp(20px,2.7vh,32px)] xl:text-[11px] ${getGobCellClasses(
        cell,
        selected,
      )}`}
    >
      {isDefect ? (
        <span>
          {cell.defectCount > 99 ? '99+' : cell.defectCount > 0 ? cell.defectCount : '!'}
        </span>
      ) : selected ? (
        <span>{cell.gob}</span>
      ) : null}
    </button>
  );
};

const BottleConveyorBracket: React.FC<{ gobCount: number }> = ({ gobCount }) => (
  <div
    className="mt-1.5 grid gap-1 xl:gap-1.5"
    style={{ gridTemplateColumns: getMachineGridColumns(gobCount) }}
  >
    <span aria-hidden="true" />
    <div style={{ gridColumn: `2 / span ${gobCount}` }} className="flex flex-col items-center">
      <div className="h-2 w-full border-x-[1.5px] border-b-[1.5px] border-[#334e68]" />
      <span className="mt-0.5 text-[8.5px] font-bold uppercase tracking-[0.06em] text-[#1e3a5f] xl:text-[9.5px]">
        BOTTLE CONVEYOR
      </span>
    </div>
  </div>
);

const MachineColumn: React.FC<{
  machine: MachineConfig;
  selectedGobId: string | null;
  activeMachineId: number | null;
  activeSectionId: string | null;
  onMachineClick: (machine: MachineConfig) => void;
  onSectionClick: (section: SectionRow, machine: MachineConfig) => void;
  onGobClick: (selection: GobSelection) => void;
}> = ({
  machine,
  selectedGobId,
  activeMachineId,
  activeSectionId,
  onMachineClick,
  onSectionClick,
  onGobClick,
}) => {
  const isMachineActive = activeMachineId === machine.id;
  const isStaggeredDown = machine.id === 2 || machine.id === 3;
  const gridTemplateColumns = getMachineGridColumns(machine.gobCount);

  return (
    <div className="flex w-full min-w-0 flex-col [--sec-col:66px] xl:[--sec-col:76px]">
      {isStaggeredDown && <ForehearthDropConnector active={isMachineActive} />}

      <div
        className={`flex w-full min-w-0 flex-col rounded-lg border p-2 transition-colors xl:p-2.5 ${
          isStaggeredDown ? 'lg:mt-0.5' : 'lg:mt-1'
        } ${
          isMachineActive
            ? 'border-blue-300 bg-blue-50/25'
            : 'border-slate-200/90 bg-white'
        }`}
      >
        {/* Machine Header */}
        <button
          type="button"
          onClick={() => onMachineClick(machine)}
          aria-pressed={isMachineActive}
          className="mb-1.5 flex flex-col items-center rounded py-0.5 text-center transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <span
            className={`text-xs font-extrabold uppercase tracking-wider xl:text-sm ${
              isMachineActive ? 'text-blue-700' : 'text-[#1e3a5f]'
            }`}
          >
            {machine.name}
          </span>
          <span className="text-[8.5px] font-bold uppercase tracking-[0.03em] text-[#1e3a5f] xl:text-[10px]">
            ({machine.sectionCount} SECTIONS | {machine.gobCount} GOBS - {machine.gobTypeLabel})
          </span>
        </button>

        {/* GOB Column Headers */}
        <div className="mb-1 grid gap-1 xl:gap-1.5" style={{ gridTemplateColumns }}>
          <span aria-hidden="true" />
          {machine.gobColumns.map((col) => (
            <span
              key={`${machine.id}-${col.gob}`}
              className="truncate text-center text-[8.5px] font-bold uppercase tracking-tight text-[#1e3a5f] xl:text-[10px] xl:tracking-[0.03em]"
              title={col.label}
            >
              {col.label}
            </span>
          ))}
        </div>

        {/* Section Rows */}
        <div className="space-y-[3px] xl:space-y-1">
          {machine.rows.map((row) => {
            const isSectionActive = activeSectionId === row.id;
            return (
              <div
                key={row.id}
                className={`grid items-center gap-1 rounded-xs xl:gap-1.5 ${
                  isSectionActive ? 'bg-blue-50/80' : ''
                }`}
                style={{ gridTemplateColumns }}
              >
                <button
                  type="button"
                  onClick={() => onSectionClick(row, machine)}
                  aria-pressed={isSectionActive}
                  title={`Select ${row.label} on ${machine.name}`}
                  className={`flex h-8 items-center whitespace-nowrap rounded-xs border px-1.5 text-left text-[9px] font-bold uppercase tracking-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 lg:h-[clamp(20px,2.7vh,32px)] xl:text-[10.5px] ${
                    isSectionActive
                      ? 'border-[#1e3a5f] bg-[#1e3a5f] text-white'
                      : 'border-[#334e68] bg-white text-[#1e3a5f] hover:bg-slate-50'
                  }`}
                >
                  {row.label}
                </button>

                {row.cells.map((cell) => (
                  <GobCellBox
                    key={cell.id}
                    machineName={machine.name}
                    cell={cell}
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
  );
};

/* ═══════════════════════════════════════════════════════════════════════════
 * MachineView
 * ═══════════════════════════════════════════════════════════════════════════ */

export const MachineView: React.FC<MachineViewProps> = ({
  machines,
  selectedGobId,
  onSelectGob,
  onSelectMachine,
  onSelectSection,
  className = '',
}) => {
  const machineConfigs = useMemo<MachineConfig[]>(
    () => machines ?? DEFAULT_MACHINE_CONFIGS,
    [machines],
  );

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
          return `${machine.name} · ${row.label} · ${cell.label} (${cell.gob})`;
        }
      }
    }
    return null;
  }, [machineConfigs, resolvedSelectedGobId]);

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

  return (
    <div className={`w-full space-y-2 ${className}`}>
      <style>{DEFECT_BLINK_CSS}</style>
      {selectedSummary && (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-1.5 text-xs font-semibold text-blue-900">
          <span>Selected: {selectedSummary}</span>
          <button
            type="button"
            onClick={() => {
              if (selectedGobId === undefined) setInternalSelectedGobId(null);
              setActiveSectionId(null);
            }}
            className="text-[11px] font-bold text-blue-700 hover:underline"
          >
            Clear
          </button>
        </div>
      )}

      <div className="w-full rounded-xl border border-slate-200 bg-white p-2 shadow-sm sm:p-2.5 lg:p-3">
        <div className="w-full">
          {/* Top Furnace & Forehearth Diagram */}
          <ForehearthSchematic activeMachineId={activeMachineId} />

          {/* Four IS Machine Columns */}
          <div className="mt-2 grid w-full grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:mt-0 lg:grid-cols-4 lg:gap-3 xl:gap-4">
            {machineConfigs.map((machine) => (
              <MachineColumn
                key={machine.id}
                machine={machine}
                selectedGobId={resolvedSelectedGobId}
                activeMachineId={activeMachineId}
                activeSectionId={activeSectionId}
                onMachineClick={handleMachineClick}
                onSectionClick={handleSectionClick}
                onGobClick={handleGobClick}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export default MachineView;