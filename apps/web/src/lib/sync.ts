import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ProjectConnection } from "@kban/client/connection";
import { clearKey, getKey } from "./keys";

export type { ConnectionStatus } from "@kban/client/connection";

/** Keeps a project document in sync with its Durable Object, using this browser's saved key. */
export function useProject(projectId: string) {
  const connection = useMemo(
    () =>
      new ProjectConnection({
        origin: location.origin,
        projectId,
        getKey: () => getKey(projectId),
        clearKey: () => clearKey(projectId),
      }),
    [projectId],
  );

  useEffect(() => {
    connection.start();
    // Reconnect immediately when the tab regains focus or the network returns.
    const wake = () => {
      if (document.visibilityState === "visible") connection.wake();
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
      connection.close();
    };
  }, [connection]);

  const state = useSyncExternalStore(connection.subscribe, connection.getState);
  return { ...state, retry: connection.retry, dispatch: connection.dispatch, subscribeActivity: connection.subscribeActivity };
}
