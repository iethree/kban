/**
 * Turns an agent session's messages (its saved transcript, then live SDK messages) into the items
 * the chat shows. Pure, so it can be tested without a window.
 */

export type ChatItem =
  | { kind: "user"; id: string; text: string; queued?: boolean }
  | { kind: "text"; id: string; text: string; streaming?: boolean; uuid?: string }
  | { kind: "thinking"; id: string; text: string; streaming?: boolean }
  | {
      kind: "tool";
      id: string;
      name: string;
      input: Record<string, unknown>;
      result?: { text: string; isError: boolean };
      uuid?: string;
    }
  | { kind: "result"; id: string; costUsd: number; error?: string };

export interface ChatState {
  items: ChatItem[];
  /** The message being streamed, so its deltas land on the right items. */
  streaming: { messageId: string; blocks: Record<number, string> } | null;
}

export const EMPTY_CHAT: ChatState = { items: [], streaming: null };

type Block = { type: string; [key: string]: unknown };

/** Loose shapes of the SDK messages this reads; anything else is ignored. */
type AnyMessage = {
  type: string;
  subtype?: string;
  uuid?: string;
  parent_tool_use_id?: string | null;
  message?: { id?: string; content?: string | Block[] };
  event?: {
    type: string;
    index?: number;
    message?: { id: string };
    content_block?: Block;
    delta?: { type: string; text?: string; thinking?: string };
  };
  total_cost_usd?: number;
  is_error?: boolean;
  result?: string;
  errors?: string[];
};

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: Block) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Adds one message. Messages from subagents (parent_tool_use_id set) stay inside their tool call. */
export function applyMessage(state: ChatState, raw: unknown): ChatState {
  const m = raw as AnyMessage;
  if (m.parent_tool_use_id) return state;

  if (m.type === "stream_event" && m.event) return applyStreamEvent(state, m.event);

  if (m.type === "assistant" && m.message) {
    const messageId = m.message.id ?? m.uuid ?? String(state.items.length);
    // The finished message replaces whatever was streamed for it.
    const items = state.items.filter((i) => !i.id.startsWith(`stream:${messageId}:`));
    const blocks = Array.isArray(m.message.content) ? m.message.content : [];
    blocks.forEach((b, index) => {
      const id = `${messageId}:${index}`;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) items.push({ kind: "text", id, text: b.text, uuid: m.uuid });
      else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
        items.push({ kind: "thinking", id, text: b.thinking });
      } else if (b.type === "tool_use") {
        items.push({
          kind: "tool",
          id: String(b.id),
          name: String(b.name),
          input: (b.input ?? {}) as Record<string, unknown>,
          uuid: m.uuid,
        });
      }
    });
    return { items, streaming: state.streaming?.messageId === messageId ? null : state.streaming };
  }

  if (m.type === "user" && m.message) {
    const content = m.message.content;
    if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
      let items = state.items;
      for (const b of content) {
        if (b.type !== "tool_result") continue;
        const result = { text: contentText(b.content), isError: !!b.is_error };
        items = items.map((i) => (i.kind === "tool" && i.id === b.tool_use_id ? { ...i, result } : i));
      }
      return { ...state, items };
    }
    const text = contentText(content);
    if (!text) return state;
    // The user's own message, from the transcript (live ones are added by `addUserMessage`).
    return { ...state, items: [...state.items, { kind: "user", id: m.uuid ?? `user:${state.items.length}`, text }] };
  }

  if (m.type === "result") {
    // A turn finished: messages sent during it were picked up.
    const items = state.items.map((i) => (i.kind === "user" && i.queued ? { ...i, queued: false } : i));
    const error = m.is_error || (m.subtype && m.subtype !== "success") ? m.result || m.errors?.join("\n") || m.subtype : undefined;
    items.push({ kind: "result", id: m.uuid ?? `result:${items.length}`, costUsd: m.total_cost_usd ?? 0, ...(error ? { error } : {}) });
    return { items, streaming: null };
  }

  return state;
}

function applyStreamEvent(state: ChatState, event: NonNullable<AnyMessage["event"]>): ChatState {
  if (event.type === "message_start" && event.message) return { ...state, streaming: { messageId: event.message.id, blocks: {} } };
  const streaming = state.streaming;
  if (!streaming || event.index === undefined) return state;
  const id = `stream:${streaming.messageId}:${event.index}`;

  if (event.type === "content_block_start" && event.content_block) {
    const kind = event.content_block.type === "thinking" ? "thinking" : event.content_block.type === "text" ? "text" : null;
    if (!kind) return state;
    return {
      streaming: { ...streaming, blocks: { ...streaming.blocks, [event.index]: kind } },
      items: [...state.items, { kind, id, text: "", streaming: true }],
    };
  }
  if (event.type === "content_block_delta" && event.delta) {
    const piece = event.delta.text ?? event.delta.thinking ?? "";
    if (!piece) return state;
    return {
      ...state,
      items: state.items.map((i) => (i.id === id && (i.kind === "text" || i.kind === "thinking") ? { ...i, text: i.text + piece } : i)),
    };
  }
  return state;
}

/** The user's message, shown at once; `queued` while the agent is still on its current turn. */
export function addUserMessage(state: ChatState, text: string, queued: boolean): ChatState {
  return { ...state, items: [...state.items, { kind: "user", id: `local:${crypto.randomUUID()}`, text, queued }] };
}

/** The sessions list's order: the supervisor's sessions first, then the rest, each keeping its order. */
export function supervisorFirst<T extends { role: string }>(sessions: T[]): T[] {
  return [...sessions.filter((s) => s.role === "supervisor"), ...sessions.filter((s) => s.role !== "supervisor")];
}

/** The name a session goes by in the sessions list and the chat header. */
export function sessionTitle(session: { title: string }): string {
  return session.title.trim() || "Untitled session";
}

/** A short label for a tool call: the command, the file or the search. */
export function toolLabel(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Bash":
      return s("command");
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit":
      return s("file_path") || s("notebook_path");
    case "Grep":
    case "Glob":
      return s("pattern");
    case "WebFetch":
      return s("url");
    case "WebSearch":
      return s("query");
    case "Task":
    case "Agent":
      return s("description");
    // The board tools: show what the agent asked or said, not an empty label.
    case "mcp__kban__request_human":
    case "mcp__kban__ask_supervisor":
      return s("question");
    case "mcp__kban__card_log":
      return s("text");
    case "mcp__kban__card_done":
      return s("summary");
    case "mcp__kban__card_follow_up":
      return s("title");
    default:
      return "";
  }
}

/** File paths a tool call touched, for "open in editor". */
export function toolPath(input: Record<string, unknown>): string | null {
  const path = input.file_path ?? input.notebook_path;
  return typeof path === "string" ? path : null;
}
