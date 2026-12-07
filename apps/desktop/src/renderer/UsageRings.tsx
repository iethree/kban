import type { ReactNode } from "react";
import { usageLevel } from "../ipc/usage";

/** Ring radii, outside in, for up to three rows. */
const RADII = [9.25, 6.25, 3.25];

export interface UsageRow {
  label: string;
  percent: number | null;
  detail: string;
}

/**
 * Usage as a small set of rings, like Claude's own apps: one ring per row, outside in. Hover or
 * focus it for a card with each row's numbers. `below` opens the card downward (for the title bar).
 */
export function UsageRings({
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
  /** Shown beside the rings, such as a percentage. */
  children?: ReactNode;
  /** Called when the card opens, to refresh what it shows. */
  onOpen?: () => void;
}) {
  const radii = RADII.slice(0, rows.length);
  const summary = rows.map((r) => `${r.label} ${r.percent === null ? "unknown" : `${Math.round(r.percent)}%`}`).join(", ");
  return (
    <span
      className={`usage-meter${below ? " is-below" : ""}${className ? ` ${className}` : ""}`}
      tabIndex={0}
      aria-label={summary}
      onMouseEnter={onOpen}
      onFocus={onOpen}
    >
      <svg className="usage-rings" viewBox="0 0 22 22" width={22} height={22} aria-hidden>
        {rows.map((row, i) => (
          <Ring key={row.label} r={radii[i]!} percent={row.percent} />
        ))}
      </svg>
      {children}
      <span className="usage-pop" role="tooltip">
        {rows.map((row, i) => (
          <span className="usage-row" key={row.label}>
            <svg className="usage-rings" viewBox="0 0 22 22" width={16} height={16} aria-hidden>
              {radii.map((r, j) => (j === i ? <Ring key={j} r={r} percent={row.percent} /> : <circle key={j} className="usage-track is-faint" r={r} cx={11} cy={11} />))}
            </svg>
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

function Ring({ r, percent }: { r: number; percent: number | null }) {
  return (
    <>
      <circle className="usage-track" r={r} cx={11} cy={11} />
      {percent !== null && percent > 0 && (
        <circle
          className={`usage-arc is-${usageLevel(percent)}`}
          r={r}
          cx={11}
          cy={11}
          pathLength={100}
          strokeDasharray={`${Math.max(percent, 2)} 100`}
          transform="rotate(-90 11 11)"
        />
      )}
    </>
  );
}
