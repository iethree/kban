import { useEffect, useState } from "react";
import { kban } from "./bridge";

/** What the project's agents spent today (and the daily limit), in the title bar. Hidden until they've spent something. */
export function SpendLabel({ projectId }: { projectId: string }) {
  const [spend, setSpend] = useState<{ today: number; dailyBudget: number | null; label: string } | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => void kban.invoke("agents:spend", projectId).then((s) => live && setSpend(s));
    load();
    // Costs land when a turn ends, which is a state change.
    const offAgents = kban.on("agent:event", (e) => {
      if (e.type === "state" && e.session.projectId === projectId) load();
    });
    const offSettings = kban.on("settings:changed", load);
    return () => {
      live = false;
      offAgents();
      offSettings();
    };
  }, [projectId]);
  if (!spend || (spend.today < 0.01 && spend.dailyBudget === null)) return null;
  const near = spend.dailyBudget !== null && spend.today >= spend.dailyBudget * 0.8;
  return (
    <span className={`desk-spend${near ? " is-near" : ""}`} title="What this project's agents spent today">
      {spend.label}
    </span>
  );
}
