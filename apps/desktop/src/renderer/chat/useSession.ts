import { useCallback, useEffect, useState } from "react";
import type { Approval, SessionRecord } from "../../ipc/contract";
import { kban } from "../bridge";
import { addUserMessage, applyMessage, EMPTY_CHAT, type ChatState } from "./model";

/** One session's chat: its transcript, then live messages, its state and its pending approvals. */
export function useSession(session: SessionRecord | null) {
  const id = session?.id ?? null;
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [record, setRecord] = useState<SessionRecord | null>(session);
  const [approvals, setApprovals] = useState<Approval[]>([]);

  useEffect(() => {
    setRecord(session);
    // Only the id matters here; later state arrives as events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    setChat(EMPTY_CHAT);
    if (!id) return;
    let current = true;
    // Live messages that arrive while the transcript loads are applied after it.
    let buffered: unknown[] | null = [];
    const off = kban.on("agent:event", (event) => {
      if (event.type === "message" && event.sessionId === id) {
        if (buffered) buffered.push(event.message);
        else setChat((c) => applyMessage(c, event.message));
      } else if (event.type === "state" && event.session.id === id) setRecord(event.session);
      else if (event.type === "approval" && event.approval.sessionId === id) setApprovals((a) => [...a, event.approval]);
      else if (event.type === "approval-done" && event.sessionId === id) setApprovals((a) => a.filter((x) => x.id !== event.approvalId));
    });
    void Promise.all([kban.invoke("agents:history", id), kban.invoke("agents:approvals")]).then(([history, pending]) => {
      if (!current) return;
      let state = EMPTY_CHAT;
      for (const m of history) state = applyMessage(state, m);
      for (const m of buffered ?? []) state = applyMessage(state, m);
      buffered = null;
      setChat(state);
      setApprovals(pending.filter((a) => a.sessionId === id));
    });
    return () => {
      current = false;
      off();
    };
  }, [id]);

  const send = useCallback(
    async (text: string) => {
      if (!id) return { ok: false as const, error: "No session." };
      const busy = record?.state === "running" || record?.state === "needs-you";
      setChat((c) => addUserMessage(c, text, busy));
      return kban.invoke("agents:send", id, text);
    },
    [id, record?.state],
  );

  return { chat, record, approvals, send };
}
