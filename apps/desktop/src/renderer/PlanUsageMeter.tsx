import { useCallback, useEffect, useState } from "react";
import { timeAgo } from "@kban/board-ui/ui";
import type { MainApi, PlanUsage } from "../ipc/contract";
import { formatReset, planHeadline, type LimitWindow } from "../ipc/usage";
import { kban } from "./bridge";
import { UsageMeter, type UsageGroup, type UsageRow } from "./UsageGrid";

/** One title-bar grid for the fullest plan window. Project spending belongs in its tooltip only. */
export function PlanUsageMeter({ projectId }: { projectId?: string }) {
  const claude = usePlanUsage();
  const codex = useCodexPlanUsage();
  const [now, setNow] = useState(() => Date.now());
  const spend = useProjectSpend(projectId, now);
  const percent = planHeadline(claude.plan, codex.plan);
  if (percent === null && !spend) return null;

  const groups: UsageGroup[] = [];
  for (const [name, plan] of [["Claude", claude.plan], ["Codex", codex.plan]] as const) {
    if (!plan?.available) continue;
    const rows: UsageRow[] = [];
    if (plan.fiveHour) rows.push(limitRow("5-hour limit", plan.fiveHour, now));
    if (plan.weekly) rows.push(limitRow("Weekly limit", plan.weekly, now));
    if (rows.length) groups.push({ name, detail: timeAgo(plan.updatedAt), rows });
  }

  const near = spend && spend.dailyBudget !== null && spend.today >= spend.dailyBudget * 0.8;
  return (
    <UsageMeter
      percent={percent}
      groups={groups}
      below
      className={near ? "usage-plan is-near" : "usage-plan"}
      note={spend && `This project · ${spend.label}`}
      onOpen={() => {
        setNow(Date.now());
        claude.load();
        codex.load();
      }}
    />
  );
}

function limitRow(label: string, window: LimitWindow, now: number): UsageRow {
  return { label, percent: window.percent, detail: formatReset(window.resetsAt, now) ?? "" };
}

/** Recheck on open as well as after turns and settings changes, in case the day rolled over. */
function useProjectSpend(projectId: string | undefined, openedAt: number) {
  const [spend, setSpend] = useState<(ReturnType<MainApi["agents:spend"]> & { projectId: string }) | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    const load = () => void kban.invoke("agents:spend", projectId).then((s) => live && setSpend({ ...s, projectId }));
    load();
    const offAgents = kban.on("agent:event", (e) => {
      if (e.type === "state" && e.session.projectId === projectId) load();
    });
    const offSettings = kban.on("settings:changed", load);
    return () => {
      live = false;
      offAgents();
      offSettings();
    };
  }, [projectId, openedAt]);
  if (!spend || spend.projectId !== projectId || (spend.today < 0.01 && spend.dailyBudget === null)) return null;
  return spend;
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
