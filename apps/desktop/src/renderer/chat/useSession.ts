import { useCallback, useEffect, useState } from "react";
import type { SessionRecord } from "../../ipc/contract";
import { applyContext, type ContextUsage } from "../../ipc/usage";
import { kban } from "../bridge";
import { addUserMessage, applyMessage, EMPTY_CHAT, type ChatState } from "./model";

/**
 * One session's chat: its transcript, then live messages, its state and how full its context is.
 * What it waits on the user for comes from its status (see statuses.ts).
 */
export function useSession(session: SessionRecord | null) {
  const id = session?.id ?? null;
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [record, setRecord] = useState<SessionRecord | null>(session);
  const [context, setContext] = useState<ContextUsage | null>(null);

  useEffect(() => {
    setRecord(session);
    // Only the id matters here; later state arrives as events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    setChat(EMPTY_CHAT);
    setContext(null);
    if (!id) return;
    let current = true;
    // Live messages that arrive while the transcript loads are applied after it.
    let buffered: unknown[] | null = [];
    const off = kban.on("agent:event", (event) => {
      if (event.type === "message" && event.sessionId === id) {
        if (buffered) buffered.push(event.message);
        else {
          setChat((c) => applyMessage(c, event.message));
          setContext((c) => applyContext(c, event.message));
        }
      } else if (event.type === "state" && event.session.id === id) setRecord(event.session);
    });
    void kban.invoke("agents:history", id).then((history) => {
      if (!current) return;
      let state = EMPTY_CHAT;
      let ctx: ContextUsage | null = null;
      for (const m of [...history, ...(buffered ?? [])]) {
        state = applyMessage(state, m);
        ctx = applyContext(ctx, m);
      }
      buffered = null;
      setChat(state);
      setContext(ctx);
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
      const messageId = `local:${crypto.randomUUID()}`;
      setChat((c) => addUserMessage(c, text, busy, messageId));
      const result = await kban.invoke("agents:send", id, text).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
      if (!result.ok) setChat((c) => ({ ...c, items: c.items.filter((item) => item.id !== messageId) }));
      return result;
    },
    [id, record?.state],
  );

  return { chat, record, context, send };
}
