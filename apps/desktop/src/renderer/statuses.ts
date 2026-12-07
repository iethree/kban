import { useEffect, useSyncExternalStore } from "react";
import type { AgentStatus } from "../ipc/contract";
import { kban } from "./bridge";

/**
 * Every session's status from the main process (see ipc/status.ts), shared by the sidebar, the
 * sessions lists and the card panel: loaded once, then kept up to date from `agent:status`.
 */
let statuses: ReadonlyMap<string, AgentStatus> = new Map();
const listeners = new Set<() => void>();
let started = false;

function start() {
  if (started) return;
  started = true;
  // Changes that arrive before the list does are kept, and win over the list's older copy.
  const early = new Map<string, AgentStatus>();
  let loaded = false;
  kban.on("agent:status", (s) => {
    if (!loaded) early.set(s.sessionId, s);
    set(new Map(statuses).set(s.sessionId, s));
  });
  void kban.invoke("agents:statuses", {}).then((list) => {
    loaded = true;
    set(new Map([...list.map((s) => [s.sessionId, s] as const), ...early]));
  });
}

function set(next: ReadonlyMap<string, AgentStatus>) {
  statuses = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Every session's status, by session id. */
export function useAgentStatuses(): ReadonlyMap<string, AgentStatus> {
  return useSyncExternalStore(subscribe, () => statuses);
}

/**
 * While the session is open and the window has focus, the user sees it: an unseen session is marked
 * seen straight away, or when the window comes back into focus.
 */
export function useMarkSeen(sessionId: string | null, status: AgentStatus | undefined) {
  const unseen = !!status?.unseen;
  useEffect(() => {
    if (!sessionId || !unseen) return;
    const mark = () => {
      if (document.hasFocus()) void kban.invoke("agents:seen", sessionId);
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [sessionId, unseen]);
}
