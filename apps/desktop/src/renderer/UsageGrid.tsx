import { usageLevel } from "../ipc/usage";

/** Each grid is a SIDE × SIDE square of squares, so one square is 6.25% of the limit. */
export const GRID_SIDE = 4;
const CELLS = GRID_SIDE * GRID_SIDE;
/** Square size and gap, in whole px so every square and gap renders the same size. */
const CELL = 3;
const GAP = 1;
const SIZE = GRID_SIDE * (CELL + GAP) - GAP;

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

export interface UsageGroup {
  name?: string;
  detail?: string;
  rows: UsageRow[];
}

/** One grid with a breakdown on hover or focus. Title-bar meters open downward. */
export function UsageMeter({
  percent,
  groups,
  note,
  below = false,
  className,
  onOpen,
}: {
  percent: number | null;
  groups: UsageGroup[];
  note?: string | null;
  below?: boolean;
  className?: string;
  onOpen?: () => void;
}) {
  const summary = groups.map(({ name, rows }) => {
    const limits = rows.map((r) => `${r.label} ${r.percent === null ? "unknown" : `${Math.round(r.percent)}%`}`).join(", ");
    return name ? `${name}: ${limits}` : limits;
  });
  if (note) summary.push(note);
  return (
    <span
      className={`usage-meter${below ? " is-below" : ""}${className ? ` ${className}` : ""}`}
      tabIndex={0}
      aria-label={summary.join(", ")}
      onMouseEnter={onOpen}
      onFocus={onOpen}
    >
      <UsageGrid percent={percent} />
      <span className="usage-pop" role="tooltip">
        {groups.map(({ name, detail, rows }) => (
          <span className="usage-group" key={name ?? "context"}>
            {name && (
              <span className="usage-heading">
                {name}
                <small>{detail}</small>
              </span>
            )}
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
          </span>
        ))}
        {note && <span className="usage-note">{note}</span>}
      </span>
    </span>
  );
}

/** One limit's grid. Each row fills left to right, bottom row first. */
function UsageGrid({ percent }: { percent: number | null }) {
  const filled = filledCells(percent);
  const level = usageLevel(percent);
  return (
    <svg className="usage-grid" viewBox={`0 0 ${SIZE} ${SIZE}`} width={SIZE} height={SIZE} aria-hidden>
      {Array.from({ length: CELLS }, (_, i) => {
        const col = i % GRID_SIDE;
        const row = GRID_SIDE - 1 - Math.floor(i / GRID_SIDE);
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
