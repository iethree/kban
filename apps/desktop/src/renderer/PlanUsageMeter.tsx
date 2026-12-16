import { useCallback, useEffect, useState } from "react";
import { timeAgo } from "@kban/board-ui/ui";
import type { PlanUsage } from "../ipc/contract";
import { formatReset, planHeadline, usageLevel, type LimitWindow } from "../ipc/usage";
import { kban } from "./bridge";
import { UsageGrids, type UsageRow } from "./UsageGrid";

/**
 * How much of the Claude plan's 5-hour and weekly limits are used, in the title bar: two dot
 * grids, 5-hour then weekly, and the higher of the two. Hover or focus it for each limit and when it resets.
 * Hidden when Claude Code isn't signed in with a plan, since the limits don't apply.
 */
export function PlanUsageMeter() {
  const { plan, load } = usePlanUsage();
  const [now, setNow] = useState(() => Date.now());
  if (plan && !plan.available) return null;
  const rows = [limitRow("5-hour limit", plan, plan?.fiveHour, now), limitRow("Weekly limit", plan, plan?.weekly, now)];
  const headline = planHeadline(plan);
  return (
    <UsageGrids
      rows={rows}
      below
      className="usage-plan"
      note={plan ? `Claude plan usage from ${timeAgo(plan.updatedAt)}` : "Claude plan usage"}
      onOpen={() => {
        setNow(Date.now());
        load();
      }}
    >
      {headline !== null && <span className={`usage-headline is-${usageLevel(headline)}`}>{Math.round(headline)}%</span>}
    </UsageGrids>
  );
}

function limitRow(label: string, plan: PlanUsage | null, window: LimitWindow | null | undefined, now: number): UsageRow {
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
