import { useCallback, useEffect, useState } from "react";
import type { ActivityEntry } from "@kban/shared/activity";
import { applyOp } from "@kban/shared/reducer";
import type { Op } from "@kban/shared/types";
import type { ConnectionState } from "../ipc/contract";
import { kban } from "./bridge";

export const CONNECTING: ConnectionState = { doc: null, status: "connecting", peers: 1, pendingCount: 0, keyProblem: null, readOnly: false, rejected: null };

/**
 * Several projects' boards, kept in sync by the main process. Edits are applied here at once as
 * well, so a dropped card doesn't flicker back while the round trip to the main process completes.
 */
export function useBoards(projectIds: readonly string[]) {
  const key = projectIds.join("\n");
  const [states, setStates] = useState<ReadonlyMap<string, ConnectionState>>(() => new Map());

  useEffect(() => {
    const ids = key ? key.split("\n") : [];
    let current = true;
    const set = (projectId: string, state: ConnectionState) => setStates((prev) => new Map(prev).set(projectId, state));
    setStates((prev) => new Map(ids.map((id) => [id, prev.get(id) ?? CONNECTING])));
    const off = kban.on("board:state", (update) => {
      if (ids.includes(update.projectId)) set(update.projectId, update.state);
    });
    for (const id of ids) {
      void kban.invoke("board:open", id).then(
        (initial) => current && set(id, initial),
        () => {},
      );
    }
    return () => {
      current = false;
      off();
    };
  }, [key]);

  const dispatch = useCallback((projectId: string, op: Op) => {
    setStates((prev) => {
      const s = prev.get(projectId);
      return s?.doc && !s.readOnly ? new Map(prev).set(projectId, { ...s, doc: applyOp(s.doc, op, Date.now()) }) : prev;
    });
    void kban.invoke("board:dispatch", projectId, op);
  }, []);

  return { states, dispatch };
}

/** A project's board, kept in sync by the main process (see useBoards). */
export function useBoard(projectId: string) {
  const { states, dispatch: dispatchTo } = useBoards([projectId]);
  const state = states.get(projectId) ?? CONNECTING;

  const dispatch = useCallback((op: Op) => dispatchTo(projectId, op), [dispatchTo, projectId]);

  const subscribeActivity = useCallback(
    (listener: (entries: ActivityEntry[]) => void) =>
      kban.on("board:activity", (update) => {
        if (update.projectId === projectId) listener(update.entries);
      }),
    [projectId],
  );

  const retry = useCallback(() => void kban.invoke("board:retry", projectId), [projectId]);
  const setKey = useCallback((key: string) => void kban.invoke("board:setKey", projectId, key), [projectId]);

  return { ...state, dispatch, subscribeActivity, retry, setKey };
}
