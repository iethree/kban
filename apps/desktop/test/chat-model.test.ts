import { expect, test } from "bun:test";
import { addUserMessage, applyMessage, EMPTY_CHAT, sessionTitle, supervisorFirst, toolLabel, toolPath, type ChatState } from "../src/renderer/chat/model";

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
