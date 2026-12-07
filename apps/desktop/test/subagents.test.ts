import { expect, test } from "bun:test";
import { applyMessage, EMPTY_CHAT, type ChatState } from "../src/renderer/chat/model";
import { EMPTY_SUBAGENTS, parseTaskNotices, subagentsOf, trackSubagents, usageLabel } from "../src/ipc/subagents";

const apply = (state: ChatState, ...messages: unknown[]) => messages.reduce<ChatState>((s, m) => applyMessage(s, m), state);

const spawn = (id: string, input: Record<string, unknown>, parent: string | null = null) => ({
  type: "assistant",
  uuid: `u-${id}`,
  parent_tool_use_id: parent,
  message: { id: `m-${id}`, content: [{ type: "tool_use", id, name: "Agent", input }] },
});

const toolResult = (id: string, text: string, opts: { parent?: string | null; isError?: boolean } = {}) => ({
  type: "user",
  parent_tool_use_id: opts.parent ?? null,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: !!opts.isError }] },
});

const say = (parent: string, id: string, text: string) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  agent_id: "agent-1",
  message: { id, content: [{ type: "text", text }] },
});

test("groups a subagent's messages under the tool call that spawned it", () => {
  const s = apply(
    EMPTY_CHAT,
    spawn("t1", { description: "Find the bug", subagent_type: "Explore", prompt: "Look for the bug in a.ts" }),
    { type: "user", parent_tool_use_id: "t1", message: { role: "user", content: "Look for the bug in a.ts" } },
    { type: "user", parent_tool_use_id: "t1", isMeta: true, message: { role: "user", content: "<system-reminder>…</system-reminder>" } },
    say("t1", "s1", "Reading a.ts"),
    {
      type: "assistant",
      parent_tool_use_id: "t1",
      message: { id: "s2", content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "/r/a.ts" } }] },
    },
    toolResult("t2", "const a = 1;", { parent: "t1" }),
    // Partial messages from a subagent aren't streamed into the session's chat.
    { type: "stream_event", parent_tool_use_id: "t1", event: { type: "message_start", message: { id: "s3" } } },
    toolResult("t1", "It's on line 3.\nagentId: agent-1 (use SendMessage to continue)\n<usage>subagent_tokens: 12345\ntool_uses: 1\nduration_ms: 65000</usage>"),
  );

  // The session's own chat has just the one tool call.
  expect(s.items.map((i) => i.id)).toEqual(["t1"]);
  expect(s.streaming).toBeNull();
  // The prompt shows on the subagent's card, so it isn't repeated in its thread; meta messages are skipped.
  expect(s.threads.t1).toEqual([
    { kind: "text", id: "s1:0", text: "Reading a.ts" },
    { kind: "tool", id: "t2", name: "Read", input: { file_path: "/r/a.ts" }, result: { text: "const a = 1;", isError: false } },
  ]);
  expect(s.subagents.t1).toEqual({
    toolUseId: "t1",
    parentToolUseId: null,
    agentId: "agent-1",
    description: "Find the bug",
    agentType: "Explore",
    prompt: "Look for the bug in a.ts",
    background: false,
    status: "done",
    usage: { tokens: 12345, toolUses: 1, durationMs: 65000 },
    report: "It's on line 3.",
  });
});

test("a subagent that fails, and a subagent spawned by a subagent", () => {
  const s = apply(
    EMPTY_CHAT,
    spawn("t1", { description: "Outer" }),
    spawn("t2", { description: "Inner", subagent_type: "general-purpose" }, "t1"),
    say("t2", "i1", "inner work"),
    toolResult("t2", "Agent crashed", { parent: "t1", isError: true }),
  );
  expect(s.items.map((i) => i.id)).toEqual(["t1"]);
  // The inner Agent call is part of the outer subagent's thread; the inner one's messages are its own.
  expect(s.threads.t1!.map((i) => i.id)).toEqual(["t2"]);
  expect(s.threads.t2!.map((i) => i.id)).toEqual(["i1:0"]);
  expect(s.subagents.t1).toMatchObject({ description: "Outer", status: "running", parentToolUseId: null });
  expect(s.subagents.t2).toMatchObject({ description: "Inner", status: "failed", parentToolUseId: "t1", report: "Agent crashed" });
});

test("a background subagent, live: task events give its status and usage", () => {
  let s = apply(
    EMPTY_CHAT,
    spawn("t1", { description: "Survey", run_in_background: true }),
    { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "t1", description: "Survey", task_type: "local_agent", is_backgrounded: true },
    toolResult("t1", "Async agent launched successfully.\nagentId: a1 (internal ID)\nThe agent is working in the background."),
    { type: "system", subtype: "task_progress", task_id: "a1", tool_use_id: "t1", description: "Survey", usage: { total_tokens: 900, tool_uses: 2, duration_ms: 3000 }, summary: "Reading docs" },
  );
  expect(s.subagents.t1).toMatchObject({ agentId: "a1", background: true, status: "running", progress: "Reading docs", usage: { tokens: 900, toolUses: 2, durationMs: 3000 } });
  expect(s.subagents.t1!.report).toBeUndefined();

  s = apply(s, {
    type: "system",
    subtype: "task_notification",
    task_id: "a1",
    tool_use_id: "t1",
    status: "completed",
    summary: "Agent finished",
    output_file: "",
    usage: { total_tokens: 4000, tool_uses: 7, duration_ms: 90000 },
  });
  expect(s.subagents.t1).toMatchObject({ status: "done", usage: { tokens: 4000, toolUses: 7, durationMs: 90000 } });

  // task_updated can stop it.
  s = apply(s, { type: "system", subtype: "task_updated", task_id: "a1", patch: { status: "killed" } });
  expect(s.subagents.t1!.status).toBe("stopped");
});

test("a background subagent, from the transcript: its notification and hand-back go on its card, not in the chat", () => {
  const notification = (taskId: string, toolUseId: string, status: string) =>
    `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>${status}</status>\n<summary>Agent "Survey" finished</summary>\n<result>This agent's report was delivered to you as a message from "${taskId}" (its SubagentHandback call). Read it there; it is not repeated here.\n</result>\n<usage><subagent_tokens>85642</subagent_tokens><tool_uses>33</tool_uses><duration_ms>147250</duration_ms></usage>\n</task-notification>`;
  const s = apply(
    EMPTY_CHAT,
    spawn("t1", { description: "Survey" }),
    toolResult("t1", "Async agent launched successfully. (internal)\nagentId: a1 (internal ID - do not mention to user.)\nThe agent is working in the background."),
    {
      type: "user",
      uuid: "h",
      message: {
        role: "user",
        content: `<system-reminder>\nnoise\n</system-reminder>\nAnother Claude session sent a message:\n<agent-message from="a1">\n[Subagent hand-back] The text below is the final report. The report follows:\n  ## Findings\n  \n  - one\n  - two`,
      },
    },
    { type: "user", uuid: "n", message: { role: "user", content: notification("a1", "t1", "completed") } },
    // A background command's notification isn't a subagent's: it shows as a notice.
    { type: "user", uuid: "n2", message: { role: "user", content: notification("b7", "t9", "completed").replace('Agent "Survey" finished', "Background command finished") } },
  );
  expect(s.items).toEqual([
    expect.objectContaining({ kind: "tool", id: "t1" }),
    { kind: "notice", id: "n2:0", text: "Background command finished" },
  ]);
  // A hand-back from an agent that isn't one of the session's stays a message.
  const other = apply(s, { type: "user", uuid: "o", message: { role: "user", content: '<agent-message from="peer">\nhello\n</agent-message>' } });
  expect(other.items.at(-1)).toMatchObject({ kind: "user", id: "o" });
  expect(s.subagents.t1).toMatchObject({
    agentId: "a1",
    background: true,
    status: "done",
    usage: { tokens: 85642, toolUses: 33, durationMs: 147250 },
    report: "## Findings\n\n- one\n- two",
  });
});

test("task events for a subagent not seen yet, and for tasks that aren't subagents", () => {
  let subagents = trackSubagents(EMPTY_SUBAGENTS, { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "t5", description: "npm test", task_type: "local_bash" });
  expect(subagents).toBe(EMPTY_SUBAGENTS);
  subagents = trackSubagents(subagents, { type: "system", subtype: "task_started", task_id: "a2", tool_use_id: "t6", description: "Review", subagent_type: "general-purpose", prompt: "Review it" });
  expect(subagents.t6).toMatchObject({ agentId: "a2", description: "Review", agentType: "general-purpose", prompt: "Review it", status: "running" });
  // Nothing new: the same object back, so React doesn't render again.
  expect(trackSubagents(subagents, { type: "stream_event", event: { type: "ping" } })).toBe(subagents);
  expect(trackSubagents(subagents, { type: "system", subtype: "task_progress", task_id: "zz", usage: { total_tokens: 1 } })).toBe(subagents);
});

test("subagentsOf lists a transcript's subagents, and usage reads short", () => {
  const list = subagentsOf([spawn("t1", { description: "One" }), spawn("t2", { description: "Two" }, "t1"), toolResult("t1", "done")]);
  expect(list.map((a) => [a.description, a.status, a.parentToolUseId])).toEqual([
    ["One", "done", null],
    ["Two", "running", "t1"],
  ]);
  expect(usageLabel({ tokens: 12345, toolUses: 1, durationMs: 65000 })).toBe("12k tokens · 1 tool use · 1m 5s");
  expect(usageLabel({ tokens: 800, toolUses: 3, durationMs: 0 })).toBe("800 tokens · 3 tool uses");
  expect(usageLabel(undefined)).toBe("");
  expect(parseTaskNotices("Fix the bug")).toEqual([]);
});
