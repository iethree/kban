import { useCallback, useEffect, useState } from "react";
import { timeAgo } from "@kban/board-ui/ui";
import type { PlanUsage } from "../../ipc/contract";
import { contextPercent, formatReset, formatTokens, usageLevel, type ContextUsage, type LimitWindow } from "../../ipc/usage";
import { kban } from "../bridge";

/** Ring radii, outside in: the session's context, the 5-hour limit, the weekly limit. */
const RADII = [9.25, 6.25, 3.25];

interface Row {
  label: string;
  percent: number | null;
  detail: string;
}

/**
 * A small set of rings under the chat, like Claude's own apps: outside in, how full the session's
 * context is, and how much of the plan's 5-hour and weekly limits are used. Hover or focus it for
 * the numbers and when the limits reset.
 */
export function UsageMeter({ context }: { context: ContextUsage | null }) {
  const { plan, load } = usePlanUsage();
  const [now, setNow] = useState(() => Date.now());
  const ctx = useKnownWindow(context);

  const rows: Row[] = [contextRow(ctx), limitRow("5-hour limit", plan, plan?.fiveHour, now), limitRow("Weekly limit", plan, plan?.weekly, now)];
  const summary = rows.map((r) => `${r.label} ${r.percent === null ? "unknown" : `${Math.round(r.percent)}%`}`).join(", ");
  const open = () => {
    setNow(Date.now());
    load();
  };

  return (
    <span className="usage-meter" tabIndex={0} aria-label={summary} onMouseEnter={open} onFocus={open}>
      <svg className="usage-rings" viewBox="0 0 22 22" width={22} height={22} aria-hidden>
        {rows.map((row, i) => (
          <Ring key={row.label} r={RADII[i]!} percent={row.percent} />
        ))}
      </svg>
      <span className="usage-pop" role="tooltip">
        {rows.map((row, i) => (
          <span className="usage-row" key={row.label}>
            <svg className="usage-rings" viewBox="0 0 22 22" width={16} height={16} aria-hidden>
              {RADII.map((r, j) => (j === i ? <Ring key={j} r={r} percent={row.percent} /> : <circle key={j} className="usage-track is-faint" r={r} cx={11} cy={11} />))}
            </svg>
            <span className="usage-label">
              {row.label}
              <small>{row.detail}</small>
            </span>
            <span className={`usage-pct is-${usageLevel(row.percent)}`}>{row.percent === null ? "—" : `${Math.round(row.percent)}%`}</span>
          </span>
        ))}
        {plan?.available && <span className="usage-note">Plan usage from {timeAgo(plan.updatedAt)}</span>}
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

function contextRow(ctx: ContextUsage | null): Row {
  const percent = contextPercent(ctx);
  const detail = !ctx ? "Fills as the chat goes on" : ctx.max ? `${formatTokens(ctx.used)} of ${formatTokens(ctx.max)} tokens` : `${formatTokens(ctx.used)} tokens`;
  return { label: "Context", percent, detail };
}

function limitRow(label: string, plan: PlanUsage | null, window: LimitWindow | null | undefined, now: number): Row {
  if (plan && !plan.available) return { label, percent: null, detail: "Claude Code isn't signed in with a plan" };
  if (!window) return { label, percent: null, detail: plan ? "Not reported" : "Not read yet" };
  return { label, percent: window.percent, detail: formatReset(window.resetsAt, now) ?? "" };
}

/** The plan's limits; `load` asks again (the main process decides whether they're stale). */
function usePlanUsage() {
  const [plan, setPlan] = useState<PlanUsage | null>(null);
  const take = useCallback((next: PlanUsage | null) => {
    if (next) setPlan((cur) => (!cur || next.updatedAt >= cur.updatedAt ? next : cur));
  }, []);
  const load = useCallback(() => void kban.invoke("agents:planUsage").then(take), [take]);
  useEffect(() => {
    load();
    return kban.on("agent:event", (event) => {
      if (event.type === "plan") take(event.plan);
    });
  }, [load, take]);
  return { plan, load };
}

/**
 * A saved session's messages say which model it used but not how big its window is; a finished turn
 * does. Windows are remembered per model so reopened sessions can show a percentage too.
 */
function useKnownWindow(context: ContextUsage | null): ContextUsage | null {
  const key = context?.model ? `kban.contextWindow.${context.model}` : null;
  useEffect(() => {
    if (key && context?.max) localStorage.setItem(key, String(context.max));
  }, [key, context?.max]);
  if (!context || context.max || !key) return context;
  const known = Number(localStorage.getItem(key));
  return known > 0 ? { ...context, max: known } : context;
}
