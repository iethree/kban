import type { MouseEvent } from "react";
import type { AgentStatus, SessionRecord } from "../../ipc/contract";
import { kban } from "../bridge";
import { sessionMenu } from "../menu-items";
import { confirmAction, copyText, popupMenu } from "../menus";
import { sessionTitle } from "./model";

/** Asks before stopping the project's supervisor, which ends its workers too. */
export function confirmStopSupervisor(workers: number) {
  return confirmAction({
    message: "Stop the supervisor?",
    detail:
      workers > 0
        ? `Its ${workers} running worker${workers === 1 ? "" : "s"} stop too, where they are. Work that hasn't landed stays in their worktrees.`
        : "No new cards start until you play it again.",
    confirm: "Stop",
    destructive: true,
  });
}

/** Running workers on the project, from the agents' statuses. */
export const liveWorkers = (statuses: ReadonlyMap<string, AgentStatus>, projectId: string) =>
  [...statuses.values()].filter((s) => s.projectId === projectId && s.role === "worker" && s.live).length;

/** Right-click on a session in the agents pane. */
export function showSessionMenu(event: MouseEvent, session: SessionRecord, statuses: ReadonlyMap<string, AgentStatus>, open: () => void) {
  void popupMenu(
    sessionMenu(session, statuses.get(session.id), {
      open,
      interrupt: () => void kban.invoke("agents:interrupt", session.id),
      stop: async () => {
        if (session.role === "supervisor") {
          if (await confirmStopSupervisor(liveWorkers(statuses, session.projectId))) void kban.invoke("supervisor:stop", session.projectId);
          return;
        }
        const ok = await confirmAction({
          message: `Stop “${sessionTitle(session)}”?`,
          detail: "It stops where it is. Its conversation is kept, so you can send it a message to carry on.",
          confirm: "Stop",
          destructive: true,
        });
        if (ok) void kban.invoke("agents:stop", session.id);
      },
      copyId: () => copyText(session.id),
    }),
    event,
  );
}
