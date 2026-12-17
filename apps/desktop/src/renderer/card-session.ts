import type { Card, CardRun, Doc } from "@kban/shared/types";
import type { AgentStatus, SessionRecord } from "../ipc/contract";

/**
 * The board can miss a state change while offline, or go quiet for a whole long turn.
 * Show a running session even before its report arrives. Past sessions may only correct
 * their own report, never hide a new worker or replace another machine's badge.
 */
export function localCardRuns(projectId: string, cards: Doc["cards"], statuses: Iterable<AgentStatus>) {
  const runs = new Map<string, { run: CardRun; live: boolean }>();
  for (const s of statuses) {
    if (s.projectId !== projectId || !s.cardId) continue;
    const card = cards[s.cardId];
    if (!card) continue;
    const report = card.run?.sessionId === s.sessionId ? card.run : undefined;
    if (s.state !== "running" && (!report || runs.has(card.id))) continue;
    runs.set(card.id, {
      run: {
        state: s.state,
        sessionId: s.sessionId,
        machine: report?.machine ?? "",
        person: report?.person ?? "",
        updatedAt: Math.max(s.changedAt, report?.updatedAt ?? 0),
      },
      live: s.live,
    });
  }
  return runs;
}

/**
 * The agent session to show when a card opens: the one its run badge names, if it's one of this
 * machine's sessions. Null when no agent is attached, or it's running somewhere else.
 */
export function attachedSession(card: Card | undefined, sessions: SessionRecord[]): string | null {
  const run = card?.run;
  if (!run) return null;
  return sessions.some((s) => s.id === run.sessionId) ? run.sessionId : null;
}
