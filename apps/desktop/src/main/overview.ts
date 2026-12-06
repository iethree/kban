import type { Doc } from "@kban/shared/types";
import { doneColumnOf } from "@kban/shared/workflow";
import type { DesktopProject } from "../ipc/contract";
import type { SessionRecord } from "./agents/store";
import type { SupervisorStatus } from "./agents/supervisor";

/** The all-projects board's columns, in order. */
export type OverviewColumn = "idle" | "running" | "needs-you" | "done-today";

export interface ProjectOverview {
  project: DesktopProject;
  column: OverviewColumn;
  supervisor: SupervisorStatus;
  /** Agents working now, on this Mac or (from the cards' run badges) on others. */
  running: number;
  /** Agents waiting for an approval or an answer. */
  waiting: number;
  /** Cards agents finished today. */
  doneToday: number;
  /** What the project's sessions on this Mac spent today, in US dollars. */
  spentToday: number;
  /** Cards that need someone, e.g. "#12 Fix login". */
  needsYou: { cardId: string | null; label: string; sessionId: string }[];
  /** The board's connection, or null if it isn't connected. */
  boardStatus: string | null;
}

export interface OverviewInput {
  project: DesktopProject;
  /** The board, if it's connected. */
  doc: Doc | null;
  boardStatus: string | null;
  supervisor: SupervisorStatus;
  /** The project's sessions on this Mac, newest first. */
  sessions: SessionRecord[];
  /** Ids of sessions running on this Mac now. */
  live: Set<string>;
  /** Session ids with an approval waiting. */
  approvals: Set<string>;
  spentToday: number;
  startOfDay: number;
}

/**
 * Where a project sits on the all-projects board. Anything waiting for the user puts it in
 * "Needs you"; otherwise any agent working (or a supervisor playing) is "Running"; a project whose
 * agents finished cards today is "Done today"; the rest are "Idle".
 */
export function projectOverview(input: OverviewInput): ProjectOverview {
  const { doc, sessions, live, startOfDay } = input;
  // Each session once: card run badges cover every machine, local sessions add what has no card.
  const states = new Map<string, { state: string; cardId: string | null; label: string }>();
  const label = (cardId: string | null, fallback: string) => {
    const card = cardId ? doc?.cards[cardId] : undefined;
    return card ? `#${card.number} ${card.title}` : fallback;
  };
  for (const s of sessions) {
    if (!live.has(s.id) && s.state !== "needs-you") continue;
    states.set(s.id, { state: input.approvals.has(s.id) ? "needs-you" : s.state, cardId: s.cardId, label: label(s.cardId, s.title) });
  }
  let doneToday = 0;
  if (doc) {
    const done = doneColumnOf(doc.columns);
    const doneIds = new Set(done?.cardIds ?? []);
    for (const card of Object.values(doc.cards)) {
      const run = card.run;
      if (!run) continue;
      if (doneIds.has(card.id)) {
        if (run.updatedAt >= startOfDay) doneToday++;
        continue;
      }
      if ((run.state === "running" || run.state === "needs-you") && !states.has(run.sessionId)) {
        states.set(run.sessionId, { state: run.state, cardId: card.id, label: `#${card.number} ${card.title}` });
      }
    }
  } else {
    doneToday = sessions.filter((s) => s.role === "worker" && s.state === "idle" && s.updatedAt >= startOfDay).length;
  }

  const entries = [...states.entries()];
  const running = entries.filter(([, e]) => e.state === "running").length;
  const needsYou = entries.filter(([, e]) => e.state === "needs-you").map(([sessionId, e]) => ({ sessionId, cardId: e.cardId, label: e.label }));
  const column: OverviewColumn = needsYou.length
    ? "needs-you"
    : running || input.supervisor === "running"
      ? "running"
      : doneToday
        ? "done-today"
        : "idle";
  return {
    project: input.project,
    column,
    supervisor: input.supervisor,
    running,
    waiting: needsYou.length,
    doneToday,
    spentToday: input.spentToday,
    needsYou,
    boardStatus: input.boardStatus,
  };
}
