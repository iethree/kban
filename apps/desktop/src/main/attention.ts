import type { Doc, Op } from "@kban/shared/types";
import { agentState, needsYouReason, type AgentStatus } from "../ipc/status";
import type { SessionRecord } from "./agents/store";

/** Something waiting for the user: an approval, or a session that asked a question or got stuck. */
export interface AttentionItem {
  sessionId: string;
  projectId: string;
  title: string;
  /** e.g. "wants to use Bash: bun test" or "is waiting for you". */
  reason: string;
}

/**
 * What needs the user across the app, one item per session: for the dock badge and the menu bar.
 * Failed sessions stay failed, so they'd never clear the badge: they get a notification instead.
 */
export function attentionItems(statuses: AgentStatus[]): AttentionItem[] {
  return statuses
    .filter((s) => s.state === "needs-you")
    .map((s) => ({ sessionId: s.sessionId, projectId: s.projectId, title: s.title, reason: needsYouReason(s) }));
}

/**
 * Card run badges from this Mac that no longer match their session, e.g. after a crash, or a
 * session stopped while the board was offline. Returns the ops that put them right: the session's
 * real state, or no badge if the session is gone.
 */
export function staleRunOps(doc: Doc, machine: string, session: (id: string) => SessionRecord | null, isLive: (id: string) => boolean): Op[] {
  const ops: Op[] = [];
  for (const card of Object.values(doc.cards)) {
    const run = card.run;
    if (!run || run.machine !== machine) continue;
    const s = session(run.sessionId);
    if (!s) {
      ops.push({ type: "setCardRun", id: card.id, run: null });
      continue;
    }
    // A running badge for a session that isn't running here any more is stale, whatever the store says.
    const state = agentState(s, isLive(s.id));
    if (state !== run.state) ops.push({ type: "setCardRun", id: card.id, run: { state, sessionId: run.sessionId, machine: run.machine, person: run.person } });
  }
  return ops;
}

/** "$1.24 today" or "$1.24 of $5 today", for the title bar. */
export function spendLabel(spentToday: number, dailyBudget: number | null): string {
  const spent = `$${spentToday.toFixed(2)}`;
  return dailyBudget === null ? `${spent} today` : `${spent} of $${dailyBudget % 1 ? dailyBudget.toFixed(2) : dailyBudget} today`;
}
