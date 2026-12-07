import { useEffect, useState } from "react";
import { Pause, Play, Square } from "lucide-react";
import type { SupervisorState } from "../ipc/contract";
import { kban } from "./bridge";
import { confirmStopSupervisor, liveWorkers } from "./chat/session-menu";
import { useAgentStatuses } from "./statuses";

const LABEL: Record<SupervisorState["status"], string> = {
  stopped: "Supervisor stopped",
  running: "Supervisor working",
  paused: "Supervisor paused",
};

/**
 * Play, pause and stop for the project's supervisor. Play starts it working through the board;
 * pause stops new cards starting (running workers carry on); stop ends it and every worker.
 */
export function SupervisorControls({ projectId, disabled, onFocus }: { projectId: string; disabled: boolean; onFocus: (sessionId: string) => void }) {
  const [state, setState] = useState<SupervisorState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const statuses = useAgentStatuses();

  useEffect(() => {
    let live = true;
    setState(null);
    setError(null);
    void kban.invoke("supervisor:state", projectId).then((s) => live && setState(s));
    const off = kban.on("supervisor:state", (s) => {
      if (s.projectId === projectId) setState(s);
    });
    return () => {
      live = false;
      off();
    };
  }, [projectId]);

  const run = async (action: () => Promise<SupervisorState | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (next) setState(next);
    } finally {
      setBusy(false);
    }
  };
  const play = () =>
    run(async () => {
      const result = await kban.invoke("supervisor:play", projectId);
      if (!result.ok) {
        setError(result.error);
        return null;
      }
      if (result.state.sessionId) onFocus(result.state.sessionId);
      return result.state;
    });

  const status = state?.status ?? "stopped";
  const title = error ?? state?.reason ?? LABEL[status];
  return (
    <div className={`desk-supervisor is-${status}${error ? " has-error" : ""}`} role="group" aria-label="Supervisor" title={title}>
      <span className="desk-supervisor-dot" aria-hidden />
      {status === "running" ? (
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void run(() => kban.invoke("supervisor:pause", projectId))} title="Pause: no new cards start">
          <Pause size={14} />
        </button>
      ) : (
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy || disabled} onClick={() => void play()} title={status === "paused" ? "Carry on" : "Work through the board"}>
          <Play size={14} />
        </button>
      )}
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        disabled={busy || status === "stopped"}
        onClick={async () => {
          if (await confirmStopSupervisor(liveWorkers(statuses, projectId))) void run(() => kban.invoke("supervisor:stop", projectId));
        }}
        title="Stop the supervisor and its workers"
      >
        <Square size={13} />
      </button>
      {error && <span className="desk-supervisor-error">{error}</span>}
    </div>
  );
}
