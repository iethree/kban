import type { ReactNode } from "react";
import { usageLevel } from "../ipc/usage";

/** Each grid is COLUMNS × ROWS squares, so one square is 2.5% of the limit. */
export const GRID_COLUMNS = 10;
export const GRID_ROWS = 4;
const CELLS = GRID_COLUMNS * GRID_ROWS;
/** Square size and gap, in px. */
const CELL = 3;
const GAP = 1;
const WIDTH = GRID_COLUMNS * (CELL + GAP) - GAP;
const HEIGHT = GRID_ROWS * (CELL + GAP) - GAP;

export interface UsageRow {
  label: string;
  percent: number | null;
  detail: string;
}

/**
 * How many of a grid's squares are filled for `percent`: at least one for any use above 0%, so a
 * little use still shows, and all of them only at 100%.
 */
export function filledCells(percent: number | null, cells = CELLS): number {
  if (percent === null || !(percent > 0)) return 0;
  if (percent >= 100) return cells;
  return Math.min(cells - 1, Math.max(1, Math.round((percent / 100) * cells)));
}

/**
 * Usage as dot-matrix grids of small squares, one grid per row, side by side. Squares fill column by
 * column, left to right, and turn amber then red as the limit gets close. Hover or focus it for a
 * card with each row's numbers. `below` opens the card downward (for the title bar).
 */
export function UsageGrids({
  rows,
  note,
  below = false,
  className,
  children,
  onOpen,
}: {
  rows: UsageRow[];
  /** A line under the rows, such as when the numbers were read. */
  note?: ReactNode;
  below?: boolean;
  className?: string;
  /** Shown beside the grids, such as a percentage. */
  children?: ReactNode;
  /** Called when the card opens, to refresh what it shows. */
  onOpen?: () => void;
}) {
  const summary = rows.map((r) => `${r.label} ${r.percent === null ? "unknown" : `${Math.round(r.percent)}%`}`).join(", ");
  return (
    <span
      className={`usage-meter${below ? " is-below" : ""}${className ? ` ${className}` : ""}`}
      tabIndex={0}
      aria-label={summary}
      onMouseEnter={onOpen}
      onFocus={onOpen}
    >
      <span className="usage-grids">
        {rows.map((row) => (
          <UsageGrid key={row.label} percent={row.percent} />
        ))}
      </span>
      {children}
      <span className="usage-pop" role="tooltip">
        {rows.map((row) => (
          <span className="usage-row" key={row.label}>
            <UsageGrid percent={row.percent} />
            <span className="usage-label">
              {row.label}
              <small>{row.detail}</small>
            </span>
            <span className={`usage-pct is-${usageLevel(row.percent)}`}>{row.percent === null ? "—" : `${Math.round(row.percent)}%`}</span>
          </span>
        ))}
        {note && <span className="usage-note">{note}</span>}
      </span>
    </span>
  );
}

/** One limit's grid. Each column fills bottom to top before the next one starts. */
function UsageGrid({ percent }: { percent: number | null }) {
  const filled = filledCells(percent);
  const level = usageLevel(percent);
  return (
    <svg className="usage-grid" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} width={WIDTH} height={HEIGHT} aria-hidden>
      {Array.from({ length: CELLS }, (_, i) => {
        const col = Math.floor(i / GRID_ROWS);
        const row = GRID_ROWS - 1 - (i % GRID_ROWS);
        return (
          <rect
            key={i}
            className={i < filled ? `usage-cell is-filled is-${level}` : "usage-cell"}
            x={col * (CELL + GAP)}
            y={row * (CELL + GAP)}
            width={CELL}
            height={CELL}
          />
        );
      })}
    </svg>
  );
}
