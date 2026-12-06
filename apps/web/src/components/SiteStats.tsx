import { useEffect, useState, type KeyboardEvent } from "react";
import { formatBytes, type ProjectRank, type SiteStats as Stats } from "@kban/shared/site-stats";
import { ChartCard, LegendKey, StatTile, Tooltip, labelIndices, niceTicks, useWidth } from "@kban/board-ui/StatsView";
import { Logo, ThemeToggle, timeAgo } from "@kban/board-ui/ui";
import { navigate } from "../lib/router";
import "./site-stats.css";

/** Series days are UTC midnights, so label them in UTC or they'd shift a day west of Greenwich. */
const fmtDay = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const fmtCount = (n: number) => Math.round(n).toLocaleString();

/**
 * The unlisted, public /stats page: how many projects there are and how many
 * are in use, plus numbers for keeping an eye on cost and abuse. Nothing on it
 * names a project.
 */
export function SiteStats() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Stats · kban";
    let cancelled = false;
    fetch("/api/stats")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`Couldn't load stats (${res.status})`))))
      .then((data: Stats) => !cancelled && setStats(data))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, []);

  const s = stats;
  const series = s?.series ?? [];
  const edits7 = s ? s.userEdits7 + s.agentEdits7 : null;

  return (
    <div className="site-stats">
      <header className="topbar">
        <a
          href="/"
          className="brand"
          onClick={(e) => {
            e.preventDefault();
            navigate("/");
          }}
        >
          <Logo />
          <span>kban</span>
        </a>
        <div className="topbar-actions">
          <ThemeToggle />
        </div>
      </header>

      <main className={`site-stats-main${s ? "" : " is-loading"}`}>
        <div className="site-stats-heading">
          <h1>Stats</h1>
          <p>
            {error ??
              (s
                ? `Updated ${timeAgo(s.generatedAt)}.${s.trackingSince ? ` Counting since ${new Date(s.trackingSince).toLocaleDateString(undefined, { dateStyle: "medium" })}; projects appear once they're next opened.` : ""}`
                : "Loading…")}
          </p>
        </div>

        <div className="stat-tiles site-stat-tiles">
          <StatTile label="Projects" value={s?.projects ?? null} format={fmtCount} note={s ? `${fmtCount(s.new7)} new this week, ${fmtCount(s.new30)} in 30 days` : ""} />
          <StatTile label="Active, 7 days" value={s?.active7 ?? null} format={fmtCount} note={s ? `${fmtCount(s.active1)} edited today` : ""} />
          <StatTile label="Active, 30 days" value={s?.active30 ?? null} format={fmtCount} note={s ? `${percent(s.active30, s.projects)} of projects` : ""} />
          <StatTile
            label="Storage"
            value={s?.bytes ?? null}
            format={formatBytes}
            note={s ? `largest project ${formatBytes(s.maxBytes)}` : ""}
          />
          <StatTile
            label="Media"
            value={s?.mediaBytes ?? null}
            format={formatBytes}
            note={s ? `${fmtCount(s.mediaFiles)} uploaded ${s.mediaFiles === 1 ? "file" : "files"}` : ""}
          />
        </div>

        <div className="stats-grid">
          <ChartCard
            title="Projects"
            subtitle="All projects, and those edited in the 7 or 30 days up to each day (UTC)"
            legend={
              <>
                <LegendKey className="is-projects">All</LegendKey>
                <LegendKey className="is-active30">Active, 30 days</LegendKey>
                <LegendKey className="is-active7">Active, 7 days</LegendKey>
              </>
            }
            wide
          >
            {series.length > 0 && (
              <LineChart
                days={series.map((p) => p.day)}
                lines={[
                  { key: "projects", label: "All", tone: "is-projects", values: series.map((p) => p.projects) },
                  { key: "active30", label: "Active, 30 days", tone: "is-active30", values: series.map((p) => p.active30) },
                  { key: "active7", label: "Active, 7 days", tone: "is-active7", values: series.map((p) => p.active7) },
                ]}
              />
            )}
          </ChartCard>

          <ChartCard title="Requests per day" subtitle="HTTP requests and WebSocket messages reaching projects">
            {series.length > 0 && (
              <LineChart
                days={series.map((p) => p.day)}
                lines={[{ key: "requests", label: "Requests", tone: "is-requests", values: series.map((p) => p.requests) }]}
              />
            )}
          </ChartCard>

          <ChartCard title="Edits per day" subtitle="Changes made in the app or over the API">
            {series.length > 0 && (
              <LineChart
                days={series.map((p) => p.day)}
                lines={[{ key: "edits", label: "Edits", tone: "is-edits", values: series.map((p) => p.edits) }]}
              />
            )}
          </ChartCard>
        </div>

        <h2 className="site-stats-section">Cost and abuse</h2>
        <div className="stat-tiles">
          <StatTile label="Requests today" value={s?.requests1 ?? null} format={fmtCount} note={s ? `${fmtCount(s.requests7)} in 7 days` : ""} />
          <StatTile
            label="Edits, 7 days"
            value={edits7}
            format={fmtCount}
            note={s ? `${percent(s.agentEdits7, edits7 ?? 0)} over the API` : ""}
          />
          <StatTile
            label="Empty projects"
            value={s?.emptyRooms ?? null}
            format={fmtCount}
            note={s ? `opened but never set up; ${fmtCount(s.emptyRooms7)} this week` : ""}
          />
          <StatTile
            label="Cards"
            value={s?.cards ?? null}
            format={fmtCount}
            note={s ? `${fmtCount(s.documents)} documents; ${fmtCount(s.protected)} projects with keys` : ""}
          />
        </div>

        <div className="stats-grid">
          <ChartCard title="Largest projects" subtitle="By storage. Tags are the start of the project's internal id, not its link">
            <RankTable rows={s?.largest ?? []} />
          </ChartCard>
          <ChartCard title="Busiest projects" subtitle="By requests in the last 7 days">
            <RankTable rows={s?.busiest ?? []} />
          </ChartCard>
        </div>
      </main>
    </div>
  );
}

const percent = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");

function RankTable({ rows }: { rows: ProjectRank[] }) {
  if (!rows.length) return <p className="site-stats-empty">Nothing yet.</p>;
  return (
    <table className="rank-table">
      <thead>
        <tr>
          <th>Project</th>
          <th>Storage</th>
          <th>Cards</th>
          <th>Docs</th>
          <th>Edits 7d</th>
          <th>Requests 7d</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.tag}>
            <td>
              <code>{r.tag}</code>
              {r.protected && <span className="rank-key">key</span>}
            </td>
            <td>{formatBytes(r.bytes)}</td>
            <td>{fmtCount(r.cards)}</td>
            <td>{fmtCount(r.documents)}</td>
            <td>{fmtCount(r.edits7)}</td>
            <td>{fmtCount(r.requests7)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const M = { top: 14, right: 44, bottom: 26, left: 40 };
const HEIGHT = 220;

type Line = { key: string; label: string; tone: string; values: number[] };

/** One or more daily series on a shared axis, with a crosshair that reads out every line. */
function LineChart({ days, lines }: { days: number[]; lines: Line[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const n = days.length;
  const ticks = niceTicks(Math.max(1, ...lines.flatMap((l) => l.values)));
  const top = ticks[ticks.length - 1]!;
  const w = Math.max(0, width - M.left - M.right);
  const h = HEIGHT - M.top - M.bottom;
  const x = (i: number) => M.left + (n === 1 ? w : (i / (n - 1)) * w);
  const y = (v: number) => M.top + h - (v / top) * h;
  const path = (values: number[]) => values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");

  const pick = (clientX: number, rect: DOMRect) => {
    const i = Math.round(((clientX - rect.left - M.left) / w) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setHover((i) => Math.max(0, Math.min(n - 1, (i ?? n - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
  };
  const summary = lines.map((l) => `${l.label}: ${l.values[n - 1]}`).join(", ");

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`${n} days to ${fmtDay(days[n - 1]!)}. ${summary}`}
          tabIndex={0}
          onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
          onPointerLeave={() => setHover(null)}
          onFocus={() => setHover(n - 1)}
          onBlur={() => setHover(null)}
          onKeyDown={onKey}
        >
          <g className="chart-grid">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={M.left} x2={M.left + w} y1={y(t)} y2={y(t)} />
                <text x={M.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                  {t.toLocaleString()}
                </text>
              </g>
            ))}
            {labelIndices(n, w).map((i) => (
              <text key={i} x={x(i)} y={HEIGHT - 6} textAnchor="middle">
                {fmtDay(days[i]!)}
              </text>
            ))}
          </g>
          {lines.map((l) => (
            <g key={l.key} className={`site-line ${l.tone}`}>
              <path d={path(l.values)} pathLength={1} />
              <circle cx={x(n - 1)} cy={y(l.values[n - 1]!)} r={4} />
            </g>
          ))}
          {lines.length === 1 && (
            <text className="chart-end-label" x={x(n - 1) + 9} y={y(lines[0]!.values[n - 1]!)} dy="0.32em">
              {lines[0]!.values[n - 1]!.toLocaleString()}
            </text>
          )}
          {hover !== null && (
            <g className="chart-crosshair">
              <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + h} />
              {lines.map((l) => (
                <circle key={l.key} className={`site-dot ${l.tone}`} cx={x(hover)} cy={y(l.values[hover]!)} r={4} />
              ))}
            </g>
          )}
        </svg>
      )}
      {hover !== null && (
        <Tooltip x={x(hover)} width={width}>
          <span>{fmtDay(days[hover]!)}</span>
          {lines.map((l) => (
            <span key={l.key} className="tooltip-row">
              <span className={`line-key ${l.tone}`} aria-hidden />
              {l.label} <strong>{l.values[hover]!.toLocaleString()}</strong>
            </span>
          ))}
        </Tooltip>
      )}
    </div>
  );
}
