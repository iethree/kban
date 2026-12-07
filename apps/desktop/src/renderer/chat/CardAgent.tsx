import { useEffect, useState } from "react";
import { Bot, MessageSquare } from "lucide-react";
import type { Card } from "@kban/shared/types";
import type { SessionRecord } from "../../ipc/contract";
import { kban } from "../bridge";
import { confirmTakeOver } from "../board-menu";
import { useAgentStatuses } from "../statuses";
import { StatusBadge } from "./ChatPanel";

/** In the card's side panel: start an agent on the card, or open the session working on it. */
export function CardAgent({ projectId, card, onOpenSession }: { projectId: string; card: Card; onOpenSession: (sessionId: string) => void }) {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void kban.invoke("agents:list", { cardId: card.id }).then(setSessions);
    return kban.on("agent:event", (event) => {
      if (event.type === "state" && event.session.cardId === card.id) {
        setSessions((list) => [event.session, ...list.filter((s) => s.id !== event.session.id)]);
      }
    });
  }, [card.id]);

  const latest = sessions[0];
  const status = useAgentStatuses().get(latest?.id ?? "");
  const state = status?.state ?? latest?.state;
  const claimedByOther = !!card.assignee && card.assignee !== "claude";

  const start = async (force: boolean) => {
    setBusy(true);
    setError(null);
    const result = await kban.invoke("agents:startCard", projectId, card.id, force);
    setBusy(false);
    if (!result.ok) return setError(result.error);
    onOpenSession(result.session.id);
  };

  return (
    <div className="side-field card-agent">
      <span className="side-label">Agent</span>
      {latest && (
        <button type="button" className="btn btn-sm card-agent-session" onClick={() => onOpenSession(latest.id)}>
          <StatusBadge session={latest} status={status} />
          <MessageSquare size={13} />
          Open chat
        </button>
      )}
      {(!latest || state === "idle" || state === "failed") && (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={async () => {
            if (claimedByOther && !(await confirmTakeOver(card))) return;
            void start(claimedByOther);
          }}
        >
          <Bot size={13} />
          {latest ? "Start a new agent" : "Start agent"}
        </button>
      )}
      {error && <p className="form-error card-agent-error">{error}</p>}
    </div>
  );
}
