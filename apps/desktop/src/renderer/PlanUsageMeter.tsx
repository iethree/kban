import { useCallback, useEffect, useState } from "react";
import { timeAgo } from "@kban/board-ui/ui";
import type { PlanUsage } from "../ipc/contract";
import { formatReset, planHeadline, usageLevel, type LimitWindow } from "../ipc/usage";
import { kban } from "./bridge";
import { UsageGrids, type UsageRow } from "./UsageGrid";

/**
 * The plans' usage in the title bar: Claude's, and Codex's beside it when Codex is turned on and
 * signed in with a plan. Each is read on its own, so one shows without the other. With both shown,
 * each is labelled with its CLI's name.
 */
export function PlanUsageMeter() {
  const codex = useCodexPlanUsage();
  const showCodex = !!codex.plan?.available && !!(codex.plan.fiveHour || codex.plan.weekly);
  return (
    <>
      <ClaudePlanMeter name={showCodex ? "Claude" : undefined} />
      {showCodex && <CodexPlanMeter plan={codex.plan!} load={codex.load} />}
    </>
  );
}

/**
 * How much of the Claude plan's 5-hour and weekly limits are used: two dot grids, 5-hour then
 * weekly, and the higher of the two. Hover or focus it for each limit and when it resets.
 * Hidden when Claude Code isn't signed in with a plan, since the limits don't apply.
 */
function ClaudePlanMeter({ name }: { name?: string }) {
  const { plan, load } = usePlanUsage();
  const [now, setNow] = useState(() => Date.now());
  if (plan && !plan.available) return null;
  const rows = [limitRow("5-hour limit", plan, plan?.fiveHour, now), limitRow("Weekly limit", plan, plan?.weekly, now)];
  return (
    <PlanMeter
      name={name}
      rows={rows}
      plan={plan}
      note={plan ? `Claude plan usage from ${timeAgo(plan.updatedAt)}` : "Claude plan usage"}
      onOpen={() => {
        setNow(Date.now());
        load();
      }}
    />
  );
}

/** Codex's plan limits, in the same grids: only the limits Codex reports (a plan may have just one). */
function CodexPlanMeter({ plan, load }: { plan: PlanUsage; load: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const rows = [
    ...(plan.fiveHour ? [limitRow("5-hour limit", plan, plan.fiveHour, now)] : []),
    ...(plan.weekly ? [limitRow("Weekly limit", plan, plan.weekly, now)] : []),
  ];
  return (
    <PlanMeter
      name="Codex"
      rows={rows}
      plan={plan}
      className="usage-codex"
      note={`Codex plan usage from ${timeAgo(plan.updatedAt)}`}
      onOpen={() => {
        setNow(Date.now());
        load();
      }}
    />
  );
}

function PlanMeter({ name, rows, plan, note, className, onOpen }: { name?: string; rows: UsageRow[]; plan: PlanUsage | null; note: string; className?: string; onOpen: () => void }) {
  const headline = planHeadline(plan);
  return (
    <UsageGrids rows={rows} name={name} below className={`usage-plan${className ? ` ${className}` : ""}`} note={note} onOpen={onOpen}>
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

/**
 * Codex's plan limits, apart from Claude's. Null (hidden) until read, and when Codex is turned off,
 * not installed or not signed in with a plan; Settings changes ask again.
 */
function useCodexPlanUsage() {
  const [plan, setPlan] = useState<PlanUsage | null>(null);
  const take = useCallback((next: PlanUsage | null) => {
    setPlan((cur) => (!next ? null : !cur || next.updatedAt >= cur.updatedAt ? next : cur));
  }, []);
  const load = useCallback(() => void kban.invoke("agents:codexPlanUsage").then(take), [take]);
  useEffect(() => {
    load();
    const offEvents = kban.on("agent:event", (event) => {
      if (event.type === "codexPlan") take(event.plan);
    });
    const offSettings = kban.on("settings:changed", load);
    return () => {
      offEvents();
      offSettings();
    };
  }, [load, take]);
  return { plan, load };
}
