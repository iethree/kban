import { expect, test } from "bun:test";
import type { NeedsYou } from "../src/ipc/status";
import {
  activeThinking,
  addUserMessage,
  applyMessage,
  chatRows,
  composerPlaceholder,
  diffStat,
  durationLabel,
  EMPTY_CHAT,
  endShowsWorking,
  imageRefs,
  inlineImages,
  isImagePath,
  sessionTitle,
  supervisorFirst,
  toolLabel,
  toolImagePaths,
  toolPath,
  turnRows,
  waitingFor,
  workSummary,
  workTotals,
  type ChatItem,
  type ChatRow,
  type ChatState,
} from "../src/renderer/chat/model";

const apply = (state: ChatState, ...messages: unknown[]) => messages.reduce<ChatState>((s, m) => applyMessage(s, m), state);

const stream = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null });

test("streams text and thinking, then replaces them with the finished message", () => {
  let s = apply(
    EMPTY_CHAT,
    stream({ type: "message_start", message: { id: "m1" } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } }),
    stream({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } }),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } }),
  );
  expect(s.items).toMatchObject([
    { kind: "thinking", text: "Hmm", streaming: true },
    { kind: "text", text: "Hello", streaming: true },
  ]);

  s = apply(s, {
    type: "assistant",
    uuid: "u1",
    parent_tool_use_id: null,
    message: { id: "m1", content: [{ type: "thinking", thinking: "Hmm, ok" }, { type: "text", text: "Hello!" }] },
  });
  expect(s.items).toEqual([
    { kind: "thinking", id: "m1:0", text: "Hmm, ok" },
    { kind: "text", id: "m1:1", text: "Hello!", uuid: "u1" },
  ]);
  expect(s.streaming).toBeNull();
});

test("pairs tool calls with their results and skips subagent messages", () => {
  const s = apply(
    EMPTY_CHAT,
    {
      type: "assistant",
      uuid: "u1",
      message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] },
    },
    { type: "assistant", parent_tool_use_id: "t9", message: { id: "sub", content: [{ type: "text", text: "inside a subagent" }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "3 pass" }], is_error: false }] } },
  );
  expect(s.items).toEqual([{ kind: "tool", id: "t1", name: "Bash", input: { command: "bun test" }, uuid: "u1", result: { text: "3 pass", isError: false } }]);
});

test("user messages from the transcript, queued live messages and turn results", () => {
  let s = apply(EMPTY_CHAT, { type: "user", uuid: "q", message: { content: "Fix it" } });
  s = addUserMessage(s, "and this", true);
  expect(s.items).toMatchObject([
    { kind: "user", text: "Fix it" },
    { kind: "user", text: "and this", queued: true },
  ]);
  s = apply(s, { type: "result", subtype: "success", uuid: "r", total_cost_usd: 0.25, is_error: false });
  expect(s.items[1]).toMatchObject({ queued: false });
  expect(s.items[2]).toEqual({ kind: "result", id: "r", costUsd: 0.25 });

  s = apply(s, { type: "result", subtype: "success", uuid: "r2", total_cost_usd: 0.25, is_error: true, result: "Invalid API key" });
  expect(s.items.at(-1)).toMatchObject({ kind: "result", error: "Invalid API key" });
});

test("tool labels and paths", () => {
  expect(toolLabel("Bash", { command: "ls" })).toBe("ls");
  expect(toolLabel("Edit", { file_path: "/r/a.ts" })).toBe("/r/a.ts");
  expect(toolLabel("Mystery", {})).toBe("");
  expect(toolLabel("mcp__kban__request_human", { question: "Which port?" })).toBe("Which port?");
  expect(toolLabel("mcp__kban__card_log", { text: "Found it" })).toBe("Found it");
  expect(toolPath({ file_path: "/r/a.ts" })).toBe("/r/a.ts");
  expect(toolPath({ command: "ls" })).toBeNull();
});

test("the sessions list puts the supervisor first and keeps the rest in order", () => {
  const sessions = [
    { id: "a", role: "chat" },
    { id: "b", role: "worker" },
    { id: "s", role: "supervisor" },
    { id: "c", role: "chat" },
  ];
  expect(supervisorFirst(sessions).map((s) => s.id)).toEqual(["s", "a", "b", "c"]);
  expect(supervisorFirst([])).toEqual([]);
});

test("a session's title, or a stand-in when it has none", () => {
  expect(sessionTitle({ title: "Fix the login form" })).toBe("Fix the login form");
  expect(sessionTitle({ title: "" })).toBe("Untitled session");
  expect(sessionTitle({ title: "   " })).toBe("Untitled session");
});

const approval = (id: string, createdAt: number) => ({ id, sessionId: "s1", toolName: "Bash", input: {}, summary: `Bash: ${id}`, createdAt, canAlwaysAllow: false });
const needs = (more: Partial<NeedsYou> = {}): NeedsYou => ({ approvals: [], question: null, askedAt: null, reason: null, ...more });

test("what a session waits on the user for: approvals and its question, oldest first", () => {
  expect(waitingFor(null)).toEqual([]);
  expect(waitingFor(undefined)).toEqual([]);
  // A limit it stopped at isn't something to answer here.
  expect(waitingFor(needs({ reason: "Spent its $5 for today." }))).toEqual([]);

  const waiting = waitingFor(needs({ approvals: [approval("a1", 10), approval("a2", 30)], question: "Which database?", askedAt: 20 }));
  expect(waiting.map((w) => w.key)).toEqual(["approval:a1", "question:20:Which database?", "approval:a2"]);
  expect(waiting[1]).toMatchObject({ kind: "question", question: "Which database?" });
  expect(waiting[0]).toMatchObject({ kind: "approval", approval: { id: "a1" } });
});

test("approvals asked at the same time keep their order", () => {
  const waiting = waitingFor(needs({ approvals: [approval("b", 5), approval("a", 5), approval("c", 5)] }));
  expect(waiting.map((w) => w.key)).toEqual(["approval:b", "approval:a", "approval:c"]);
});

test("items the user just answered are hidden until the status catches up", () => {
  const n = needs({ approvals: [approval("a1", 10)], question: "Which database?", askedAt: 20 });
  expect(waitingFor(n, new Set(["approval:a1"])).map((w) => w.key)).toEqual(["question:20:Which database?"]);
  expect(waitingFor(n, new Set(["approval:a1", "question:20:Which database?"]))).toEqual([]);
  // Asked again later, the same question is a new item.
  expect(waitingFor(needs({ question: "Which database?", askedAt: 99 }), new Set(["question:20:Which database?"]))).toHaveLength(1);
});

test("the composer asks for an answer while the agent waits on a question", () => {
  const question = waitingFor(needs({ question: "Which database?", askedAt: 1 }));
  const approvals = waitingFor(needs({ approvals: [approval("a1", 1)] }));
  expect(composerPlaceholder(true, question)).toBe("Answer…");
  expect(composerPlaceholder(false, question)).toBe("Answer…");
  expect(composerPlaceholder(true, approvals)).toBe("Queue a message for after this turn…");
  expect(composerPlaceholder(false, [])).toBe("Reply…");
});

test("the latest thinking shows as active only while the agent runs and nothing follows it", () => {
  const thinking = apply(
    EMPTY_CHAT,
    stream({ type: "message_start", message: { id: "m1" } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } }),
  );
  expect(activeThinking(thinking.items, true)).toBe("stream:m1:0");
  // Not while it isn't running, e.g. waiting on the user or interrupted.
  expect(activeThinking(thinking.items, false)).toBeNull();

  // Once it writes text after it, the thinking is done.
  const writing = apply(thinking, stream({ type: "content_block_start", index: 1, content_block: { type: "text" } }));
  expect(activeThinking(writing.items, true)).toBeNull();

  // The finished message: its thinking is still the latest item, so still active.
  const finished = apply(thinking, {
    type: "assistant",
    uuid: "u1",
    parent_tool_use_id: null,
    message: { id: "m1", content: [{ type: "thinking", thinking: "Hmm" }] },
  });
  expect(activeThinking(finished.items, true)).toBe("m1:0");

  // The turn ending stops it.
  const ended = apply(finished, { type: "result", subtype: "success", uuid: "r1", total_cost_usd: 0 });
  expect(activeThinking(ended.items, true)).toBeNull();
  expect(activeThinking([], true)).toBeNull();
});

test("a Read of an image keeps the image its result carries, for the chat to show", () => {
  let state = EMPTY_CHAT;
  state = applyMessage(state, {
    type: "assistant",
    message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/tmp/shot.png" } }] },
  });
  state = applyMessage(state, {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
        },
      ],
    },
  });
  const tool = state.items[0];
  expect(tool?.kind === "tool" && tool.result).toEqual({ text: "", isError: false, images: [{ type: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" }] });
});

test("only base64 images of the usual types come through from a result", () => {
  expect(inlineImages("text")).toEqual([]);
  expect(
    inlineImages([
      { type: "text", text: "hi" },
      { type: "image", source: { type: "url", url: "https://x/a.png" } },
      { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "PHN2Zz4=" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "abc\"><script>" } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/\n4AA=" } },
    ]),
  ).toEqual([{ type: "image/jpeg", url: "data:image/jpeg;base64,/9j/4AA=" }]);
});

test("a message's local images: Markdown images and links, and absolute paths in the text", () => {
  expect(
    imageRefs(
      'Saved a screenshot to /tmp/shot.png. Before: ![before](docs/before.PNG "old"), after: [after](file:///tmp/a%20b.jpg), ' +
        "on the web: ![web](https://example.com/a.png), and `/var/folders/x/T/s.webp`.",
    ),
  ).toEqual(["docs/before.PNG", "/tmp/a b.jpg", "/tmp/shot.png", "/var/folders/x/T/s.webp"]);
  expect(imageRefs("see https://example.com/a.png or file:///tmp/x.png or src/a.ts")).toEqual([]);
  expect(imageRefs("ls /tmp/*.png && cp a.png /tmp/b.png")).toEqual(["/tmp/b.png"]);
});

test("images a tool call read, wrote or named", () => {
  expect(toolImagePaths("Read", { file_path: "/w/out.jpeg" })).toEqual(["/w/out.jpeg"]);
  expect(toolImagePaths("Write", { file_path: "/w/a.ts" })).toEqual([]);
  expect(toolImagePaths("Bash", { command: "screencapture -x /tmp/shot.png && electron . --smoke=/tmp/k.png" })).toEqual(["/tmp/shot.png", "/tmp/k.png"]);
  expect(toolImagePaths("Grep", { pattern: "/tmp/x.png" })).toEqual([]);
  expect(isImagePath("a/B.GIF")).toBe(true);
  expect(isImagePath("a/b.png.ts")).toBe(false);
});

const tool = (id: string, name: string, input: Record<string, unknown> = {}, result: { isError?: boolean } | null = {}): ChatItem => ({
  kind: "tool",
  id,
  name,
  input,
  ...(result ? { result: { text: "", isError: !!result.isError } } : {}),
});
const text = (id: string, t = "…"): ChatItem => ({ kind: "text", id, text: t });
const think = (id: string): ChatItem => ({ kind: "thinking", id, text: "hmm" });
const user = (id: string, queued = false): ChatItem => ({ kind: "user", id, text: "do it", ...(queued ? { queued } : {}) });
const done = (id: string, durationMs?: number): ChatItem => ({ kind: "result", id, costUsd: 0, ...(durationMs ? { durationMs } : {}) });
/** Rows by id, a work row as its items' ids, a fold as its rows. */
const shape = (rows: ChatRow[]): unknown[] =>
  rows.map((r) => (r.kind === "item" ? r.item.id : r.kind === "work" ? r.items.map((i) => i.id) : { fold: shape(r.rows) }));

test("runs of tool calls, with the thinking between them, are one work row; text and subagents break them", () => {
  const items = [
    text("a"),
    think("th1"),
    tool("t1", "Bash"),
    think("th2"),
    tool("t2", "Read"),
    text("b"),
    tool("t3", "Bash"),
    tool("ag", "Agent"),
    tool("t4", "Grep"),
    tool("t5", "mcp__kban__card_done"),
  ];
  expect(shape(chatRows(items))).toEqual(["a", ["th1", "t1", "th2", "t2"], "b", ["t3"], "ag", ["t4"], "t5"]);
  // Thinking before a reply, with no tool call, stays as it is.
  expect(shape(chatRows([think("th"), text("a")]))).toEqual(["th", "a"]);
  // The row keeps its first tool call's id, which streaming doesn't change.
  expect(chatRows([{ kind: "thinking", id: "stream:m:0", text: "" }, tool("t1", "Bash")])[0]).toMatchObject({ kind: "work", id: "work:t1" });
});

test("the end of the chat shows the agent working only on a run of tool calls or the thinking it's in", () => {
  const user: ChatItem = { kind: "user", id: "u", text: "Fix it" };
  const working = (items: ChatItem[]) => endShowsWorking(chatRows(items), activeThinking(items, true));
  // Nothing yet, or the user's message not yet answered.
  expect(working([])).toBe(false);
  expect(working([user])).toBe(false);
  // A reply, with the agent's next step still to come.
  expect(working([user, text("a")])).toBe(false);
  // One tool call on its own, which can take a while.
  expect(working([user, tool("t1", "Bash", {}, null)])).toBe(false);
  // A subagent, or a board tool, in a row of its own.
  expect(working([user, tool("ag", "Agent", {}, null)])).toBe(false);
  // The thinking it's in, on its own or at the end of a run.
  expect(working([user, think("th")])).toBe(true);
  expect(working([user, tool("t1", "Bash"), think("th")])).toBe(true);
  // A run of two or more tool calls carries the equalizer.
  expect(working([user, tool("t1", "Bash"), tool("t2", "Read", {}, null)])).toBe(true);
  // A folded turn is finished work.
  const folded = turnRows([user, tool("t1", "Bash"), tool("t2", "Bash"), text("a"), { kind: "result", id: "r", costUsd: 0 }], false);
  expect(endShowsWorking(folded.slice(0, 2), null)).toBe(false);
});

test("a run's summary names two kinds of work, commands and edits first, and counts the rest", () => {
  expect(workSummary([tool("1", "Bash"), tool("2", "Bash")])).toBe("Ran 2 commands");
  expect(workSummary([tool("1", "Read", { file_path: "/a" }), tool("2", "Read", { file_path: "/a" }), tool("3", "Bash")])).toBe(
    "Ran 1 command and read 1 file",
  );
  expect(
    workSummary([
      tool("1", "Read", { file_path: "/a" }),
      tool("2", "Edit", { file_path: "/b" }),
      tool("3", "Bash"),
      tool("4", "Grep"),
      tool("5", "WebFetch"),
    ]),
  ).toBe("Ran 1 command, edited 1 file and 3 other actions");
  expect(workSummary([think("t")])).toBe("Thought");
});

test("lines an edit changes, leaving out what it keeps", () => {
  expect(diffStat("Edit", { old_string: "a\nb\nc", new_string: "a\nB\nB2\nc" })).toEqual({ added: 2, removed: 1 });
  expect(diffStat("Edit", { old_string: "x", new_string: "" })).toEqual({ added: 0, removed: 1 });
  expect(diffStat("Write", { content: "1\n2\n3" })).toEqual({ added: 3, removed: 0 });
  expect(diffStat("MultiEdit", { edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d\ne" }] })).toEqual({ added: 3, removed: 2 });
  expect(diffStat("Bash", { command: "ls" })).toBeNull();
});

test("a run's totals: failed and pending calls, and the lines its edits changed", () => {
  const items = [
    tool("1", "Bash", {}, { isError: true }),
    tool("2", "Bash", {}, null),
    tool("3", "Edit", { old_string: "a", new_string: "b\nc" }),
    // A failed edit changed nothing.
    tool("4", "Edit", { old_string: "a", new_string: "b" }, { isError: true }),
  ];
  expect(workTotals(items)).toEqual({ failed: 2, pending: 1, added: 2, removed: 1 });
});

test("a finished turn's work folds away, leaving its answer, its result and what it said on the board", () => {
  const items = [
    user("u1"),
    text("x"),
    tool("t1", "Bash"),
    text("y"),
    tool("t2", "Edit"),
    tool("t3", "Edit"),
    tool("cd", "mcp__kban__card_done"),
    text("answer"),
    done("r1", 133_000),
    user("u2"),
    tool("t4", "Bash"),
  ];
  const rows = turnRows(items, true);
  expect(shape(rows)).toEqual(["u1", { fold: ["x", ["t1"], "y", ["t2", "t3"]] }, "cd", "answer", "r1", "u2", ["t4"]]);
  expect(rows[1]).toMatchObject({ kind: "fold", id: "fold:x", durationMs: 133_000 });
  // Once the session isn't live, its last turn is finished too, though transcripts have no results.
  expect(shape(turnRows(items, false)).slice(-2)).toEqual(["u2", { fold: [["t4"]] }]);
});

test("a turn with no tool calls has nothing to fold, and a queued message doesn't start a turn", () => {
  expect(shape(turnRows([user("u1"), think("th"), text("hi"), done("r")], false))).toEqual(["u1", "th", "hi", "r"]);
  const live = [user("u1"), tool("t1", "Bash"), user("q", true), tool("t2", "Bash", {}, null)];
  expect(shape(turnRows(live, true))).toEqual(["u1", ["t1"], "q", ["t2"]]);
});

test("a turn's result keeps how long it took", () => {
  const s = apply(EMPTY_CHAT, { type: "result", subtype: "success", uuid: "r", total_cost_usd: 0.1, duration_ms: 4200 });
  expect(s.items).toEqual([{ kind: "result", id: "r", costUsd: 0.1, durationMs: 4200 }]);
  expect([durationLabel(4200), durationLabel(133_000), durationLabel(3_840_000)]).toEqual(["4s", "2m 13s", "1h 4m"]);
});
