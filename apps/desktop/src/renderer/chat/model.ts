/**
 * Turns an agent session's messages (its saved transcript, then live SDK messages) into the items
 * the chat shows. Pure, so it can be tested without a window.
 */

import { blocksText, EMPTY_SUBAGENTS, noticeSubagent, parseTaskNotices, trackSubagents, type Subagents } from "../../ipc/subagents";
import type { Approval } from "../../ipc/contract";
import type { NeedsYou } from "../../ipc/status";

export type ChatItem =
  | { kind: "user"; id: string; text: string; queued?: boolean }
  | { kind: "text"; id: string; text: string; streaming?: boolean; uuid?: string }
  | { kind: "thinking"; id: string; text: string; streaming?: boolean }
  | {
      kind: "tool";
      id: string;
      name: string;
      input: Record<string, unknown>;
      result?: { text: string; isError: boolean; images?: InlineImage[] };
      uuid?: string;
    }
  /** Claude Code telling the agent about a background task, e.g. a command that finished. */
  | { kind: "notice"; id: string; text: string }
  | { kind: "result"; id: string; costUsd: number; error?: string };

/** An image that came in a message, e.g. the one a Read of a screenshot returns, as a data: URL. */
export interface InlineImage {
  type: string;
  url: string;
}

export interface ChatState {
  items: ChatItem[];
  /** The message being streamed, so its deltas land on the right items. */
  streaming: { messageId: string; blocks: Record<number, string> } | null;
  /** The subagents the session spawned, by the tool call that spawned each. */
  subagents: Subagents;
  /** Each subagent's own messages, by the same tool call ids. */
  threads: Record<string, ChatItem[]>;
}

export const EMPTY_CHAT: ChatState = { items: [], streaming: null, subagents: EMPTY_SUBAGENTS, threads: {} };

type Block = { type: string; [key: string]: unknown };

/** Loose shapes of the SDK messages this reads; anything else is ignored. */
type AnyMessage = {
  type: string;
  subtype?: string;
  uuid?: string;
  parent_tool_use_id?: string | null;
  isMeta?: boolean;
  is_meta?: boolean;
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

/**
 * Adds one message. A subagent's messages (parent_tool_use_id set) go to its own thread, under the
 * tool call that spawned it, rather than the session's.
 */
export function applyMessage(state: ChatState, raw: unknown): ChatState {
  const m = raw as AnyMessage;
  const subagents = trackSubagents(state.subagents, raw);
  if (subagents !== state.subagents) state = { ...state, subagents };

  const parent = m.parent_tool_use_id;
  if (parent) {
    if (m.type !== "assistant" && m.type !== "user") return state;
    const thread = state.threads[parent] ?? [];
    const items = applyToItems(thread, m, { forkable: false, prompt: state.subagents[parent]?.prompt });
    return items === thread ? state : { ...state, threads: { ...state.threads, [parent]: items } };
  }

  if (m.type === "stream_event" && m.event) return applyStreamEvent(state, m.event);

  if (m.type === "assistant" && m.message) {
    const messageId = m.message.id ?? m.uuid ?? String(state.items.length);
    // The finished message replaces whatever was streamed for it.
    const items = applyToItems(
      state.items.filter((i) => !i.id.startsWith(`stream:${messageId}:`)),
      m,
      { forkable: true },
    );
    return { ...state, items, streaming: state.streaming?.messageId === messageId ? null : state.streaming };
  }

  if (m.type === "user" && m.message) {
    const notices = parseTaskNotices(blocksText(m.message.content));
    // Notices about subagents show on their cards; others, e.g. a background command finishing, as a line.
    // A hand-back from an agent that isn't one of the session's shows as the message it is.
    const unknown = notices.filter((n) => !noticeSubagent(state.subagents, n));
    if (notices.length && !unknown.some((n) => n.kind === "handback")) {
      const items = unknown.map((n, i): ChatItem => ({
        kind: "notice",
        id: `${m.uuid ?? `notice:${state.items.length}`}:${i}`,
        text: (n.kind === "notification" && n.summary) || "A background task finished.",
      }));
      return items.length ? { ...state, items: [...state.items, ...items] } : state;
    }
    const items = applyToItems(state.items, m, { forkable: true });
    return items === state.items ? state : { ...state, items };
  }

  if (m.type === "result") {
    // A turn finished: messages sent during it were picked up.
    const items = state.items.map((i) => (i.kind === "user" && i.queued ? { ...i, queued: false } : i));
    const error = m.is_error || (m.subtype && m.subtype !== "success") ? m.result || m.errors?.join("\n") || m.subtype : undefined;
    items.push({ kind: "result", id: m.uuid ?? `result:${items.length}`, costUsd: m.total_cost_usd ?? 0, ...(error ? { error } : {}) });
    return { ...state, items, streaming: null };
  }

  return state;
}

/**
 * Adds an assistant or user message's blocks to a list of items: the session's own, or a subagent's.
 * Only the session's own messages can be forked from; a subagent's first message, its prompt, is
 * shown on its card rather than again here.
 */
function applyToItems(items: ChatItem[], m: AnyMessage, opts: { forkable: boolean; prompt?: string }): ChatItem[] {
  if (!m.message || m.isMeta || m.is_meta) return items;
  const uuid = opts.forkable ? m.uuid : undefined;

  if (m.type === "assistant") {
    const messageId = m.message.id ?? m.uuid ?? String(items.length);
    const next = [...items];
    const blocks = Array.isArray(m.message.content) ? m.message.content : [];
    blocks.forEach((b, index) => {
      const id = `${messageId}:${index}`;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) next.push({ kind: "text", id, text: b.text, ...(uuid ? { uuid } : {}) });
      else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
        next.push({ kind: "thinking", id, text: b.thinking });
      } else if (b.type === "tool_use") {
        next.push({
          kind: "tool",
          id: String(b.id),
          name: String(b.name),
          input: (b.input ?? {}) as Record<string, unknown>,
          ...(uuid ? { uuid } : {}),
        });
      }
    });
    return next;
  }

  if (m.type === "user") {
    const content = m.message.content;
    if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
      let next = items;
      for (const b of content) {
        if (b.type !== "tool_result") continue;
        const images = inlineImages(b.content);
        const result = { text: blocksText(b.content), isError: !!b.is_error, ...(images.length ? { images } : {}) };
        next = next.map((i) => (i.kind === "tool" && i.id === b.tool_use_id ? { ...i, result } : i));
      }
      return next;
    }
    const text = blocksText(content);
    if (!text || (opts.prompt !== undefined && text.trim() === opts.prompt.trim())) return items;
    // The user's own message, from the transcript (live ones are added by `addUserMessage`).
    return [...items, { kind: "user", id: m.uuid ?? `user:${items.length}`, text }];
  }
  return items;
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
      ...state,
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

/**
 * The thinking item the agent is in now, which the chat shows as working: the last item, while the
 * session (or subagent) runs. Null once anything follows it or the turn ends (the turn's result is
 * an item too, and the status stops being "running").
 */
export function activeThinking(items: readonly ChatItem[], running: boolean): string | null {
  const last = items.at(-1);
  return running && last?.kind === "thinking" ? last.id : null;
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

/** Something the agent is waiting on the user for, pinned above the composer: a tool call to allow, or a question. */
export type Waiting =
  | { kind: "approval"; key: string; at: number; approval: Approval }
  | { kind: "question"; key: string; at: number; question: string };

/**
 * What the session is waiting on the user for, oldest first, from its status (see ipc/status.ts).
 * `answered` holds the keys of items the user has just answered, hidden until the status catches up.
 */
export function waitingFor(needs: NeedsYou | null | undefined, answered: ReadonlySet<string> = new Set()): Waiting[] {
  if (!needs) return [];
  const items: Waiting[] = needs.approvals.map((approval) => ({ kind: "approval", key: `approval:${approval.id}`, at: approval.createdAt ?? 0, approval }));
  if (needs.question) {
    const at = needs.askedAt ?? 0;
    items.push({ kind: "question", key: `question:${at}:${needs.question}`, at, question: needs.question });
  }
  // A stable sort: approvals keep the order they came in when their times tie.
  return items.filter((w) => !answered.has(w.key)).sort((a, b) => a.at - b.at);
}

/** The composer's placeholder: an answer when the agent asked something, else a reply, queued while it works. */
export function composerPlaceholder(busy: boolean, waiting: readonly Waiting[]): string {
  if (waiting.some((w) => w.kind === "question")) return "Answer…";
  return busy ? "Queue a message for after this turn…" : "Reply…";
}

/** The image types the chat shows from a message's base64 image blocks. */
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The base64 images among a tool result's blocks. */
export function inlineImages(content: unknown): InlineImage[] {
  if (!Array.isArray(content)) return [];
  const images: InlineImage[] = [];
  for (const b of content as Block[]) {
    const source = b.type === "image" ? (b.source as { type?: string; media_type?: string; data?: string } | undefined) : undefined;
    if (source?.type !== "base64" || typeof source.data !== "string" || !INLINE_TYPES.has(String(source.media_type))) continue;
    // Base64 only: nothing in it can end the URL or add to it.
    if (!/^[A-Za-z0-9+/=\s]*$/.test(source.data)) continue;
    images.push({ type: String(source.media_type), url: `data:${source.media_type};base64,${source.data.replace(/\s/g, "")}` });
  }
  return images;
}

const IMAGE_EXT = "png|jpe?g|gif|webp|bmp|svg|avif";
/** Whether a path's name says it's an image. */
export const isImagePath = (path: string) => new RegExp(`\\.(?:${IMAGE_EXT})$`, "i").test(path);

/** Absolute paths to images in some text, e.g. "saved a screenshot to /tmp/shot.png". */
const BARE_PATH = new RegExp(`(?:^|[\\s(\\[\`'"=])(/(?!/)[^\\s'"\`()<>\\[\\]*?{}$]*\\.(?:${IMAGE_EXT}))(?=$|[\\s)\\]\`'",.:;!?])`, "gi");
/** Markdown images and links: ![alt](src) and [text](src), with an optional title. */
const MD_REF = /(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

/** A local path from a Markdown link's target, or null for web and data URLs. */
function localPath(src: string): string | null {
  if (/^file:\/\//i.test(src)) {
    try {
      return decodeURIComponent(new URL(src).pathname);
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//") || src.startsWith("#")) return null;
  try {
    return decodeURIComponent(src);
  } catch {
    return src;
  }
}

/**
 * Local images a message points at, to show as thumbnails: Markdown images and links to image
 * files (relative ones are from the session's folder), and absolute image paths in the text.
 * Images on the web are left to the Markdown, which shows them itself.
 */
export function imageRefs(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(MD_REF)) {
    const path = localPath(m[3]!);
    if (path && isImagePath(path)) found.add(path);
  }
  // Markdown links were read above; their targets aren't read again as bare paths, which could differ (%20).
  for (const m of text.replace(MD_REF, " ").matchAll(BARE_PATH)) found.add(m[1]!);
  return [...found];
}

/**
 * The text without its Markdown images of local files, which the window can't load from a page
 * (they're shown as thumbnails instead); their alt text stays, if any.
 */
export function withoutLocalImages(text: string): string {
  return text.replace(MD_REF, (all, bang: string, alt: string, src: string) => (bang && localPath(src) !== null ? alt : all));
}

/** Images a tool call wrote or read, by path: a Read, Write or Edit of an image, or images a command names. */
export function toolImagePaths(name: string, input: Record<string, unknown>): string[] {
  if (name === "Bash") return typeof input.command === "string" ? imageRefs(input.command) : [];
  const path = toolPath(input);
  return path && isImagePath(path) ? [path] : [];
}
