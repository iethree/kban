import type { Card } from "@kban/shared/types";
import type { SessionRecord } from "../ipc/contract";

/**
 * The agent session to show when a card opens: the one its run badge names, if it's one of this
 * machine's sessions. Null when no agent is attached, or it's running somewhere else.
 */
export function attachedSession(card: Card | undefined, sessions: SessionRecord[]): string | null {
  const run = card?.run;
  if (!run) return null;
  return sessions.some((s) => s.id === run.sessionId) ? run.sessionId : null;
}
