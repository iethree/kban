import { useCallback, useEffect, useState } from "react";
import type { ActivityEntry } from "@kban/shared/activity";
import { applyOp } from "@kban/shared/reducer";
import type { Op } from "@kban/shared/types";
import type { ConnectionState } from "../ipc/contract";
import { kban } from "./bridge";

const CONNECTING: ConnectionState = { doc: null, status: "connecting", peers: 1, pendingCount: 0, keyProblem: null, readOnly: false, rejected: null };

/**
 * A project's board, kept in sync by the main process. Edits are applied here at once as well, so
 * a dropped card doesn't flicker back while the round trip to the main process completes.
 */
export function useBoard(projectId: string) {
  const [state, setState] = useState<ConnectionState>(CONNECTING);

  useEffect(() => {
    let current = true;
    setState(CONNECTING);
    const off = kban.on("board:state", (update) => {
      if (update.projectId === projectId) setState(update.state);
    });
    void kban.invoke("board:open", projectId).then((initial) => {
      if (current) setState(initial);
    });
    return () => {
      current = false;
      off();
    };
  }, [projectId]);

  const dispatch = useCallback(
    (op: Op) => {
      setState((s) => (s.doc && !s.readOnly ? { ...s, doc: applyOp(s.doc, op, Date.now()) } : s));
      void kban.invoke("board:dispatch", projectId, op);
    },
    [projectId],
  );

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
