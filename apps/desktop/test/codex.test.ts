import { expect, test } from "bun:test";
import { homedir } from "node:os";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  codexHistory,
  codexPermissions,
  codexQuery,
  CodexTranslator,
  diffSides,
  listCodexModels,
  readCodexRateLimits,
  turnOfMessage,
  unwrapShell,
  type CodexProcess,
  type SpawnCodex,
} from "../src/main/agents/codex";
import { boardMcpServer } from "../src/main/agents/mcp";

type Json = Record<string, any>;

/**
 * Plays `codex app-server`: answers requests with `answer` (by method), and lets the test send
 * notifications and requests of its own and read what the client sent.
 */
function fakeServer(answer: (method: string, params: Json) => unknown = () => ({})) {
  const sent: Json[] = [];
  const spawned: { path: string; cwd: string }[] = [];
  let deliver: (line: string) => void = () => {};
  let exit: (code: number | null, detail: string) => void = () => {};
  let killed = false;
  const replies = new Map<number, (result: Json) => void>();
  let serverId = 1000;
  const proc: CodexProcess = {
    write(line) {
      const m = JSON.parse(line);
      sent.push(m);
      if (m.method && m.id !== undefined) {
        let reply: Json;
        try {
          reply = { id: m.id, result: answer(m.method, m.params ?? {}) };
        } catch (err) {
          reply = { id: m.id, error: { code: -1, message: (err as Error).message } };
        }
        queueMicrotask(() => deliver(JSON.stringify(reply)));
      } else if (m.id !== undefined && !m.method) replies.get(m.id)?.(m.result ?? { error: m.error });
    },
    onLine: (fn) => void (deliver = fn),
    onExit: (fn) => void (exit = fn),
    kill: () => void (killed = true),
  };
  const spawn: SpawnCodex = (path, { cwd }) => {
    spawned.push({ path, cwd });
    return proc;
  };
  return {
    spawn,
    sent,
    spawned,
    killed: () => killed,
    notify: (method: string, params: Json) => deliver(JSON.stringify({ method, params })),
    /** Sends a request to the client; resolves with its answer. */
    ask: (method: string, params: Json) =>
      new Promise<Json>((resolve) => {
        const id = serverId++;
        replies.set(id, resolve);
        deliver(JSON.stringify({ id, method, params }));
      }),
    exit: (code: number | null, detail = "") => exit(code, detail),
    requests: (method: string) => sent.filter((m) => m.method === method && m.id !== undefined).map((m) => m.params),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

/** A prompt the test feeds a message at a time, like the runtime's inbox. */
function inbox() {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const iterable: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!queue.length) await new Promise<void>((r) => (wake = r));
        const text = queue.shift();
        if (text !== undefined) yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage;
      }
    },
  };
  return {
    iterable,
    push: (text: string) => (queue.push(text), wake?.()),
    close: () => ((closed = true), wake?.()),
  };
}

function drain(query: AsyncIterable<unknown>) {
  const messages: Json[] = [];
  const done = (async () => {
    try {
      for await (const m of query) messages.push(m as Json);
    } catch (err) {
      messages.push({ type: "thrown", error: (err as Error).message });
    }
  })();
  return { messages, done };
}

const threadAnswer = (method: string) =>
  method === "thread/start" || method === "thread/resume" || method === "thread/fork"
    ? { thread: { id: method === "thread/resume" ? "th-old" : "th-new" }, model: "gpt-6" }
    : method === "turn/start"
      ? { turn: { id: "turn-1" } }
      : {};

test("unwrapShell takes off the shell Codex runs commands in", () => {
  expect(unwrapShell("/bin/zsh -lc 'git status'")).toBe("git status");
  expect(unwrapShell(`/bin/zsh -lc "git commit -m 'add c'"`)).toBe("git commit -m 'add c'");
  expect(unwrapShell("bash -c 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
  expect(unwrapShell("ls -la")).toBe("ls -la");
});

test("diffSides reads what a change takes out and puts in", () => {
  expect(diffSides("@@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file")).toEqual({ removed: "keep\nold", added: "keep\nnew" });
  // A new file's diff is its text.
  expect(diffSides("hello\nworld")).toEqual({ removed: "", added: "hello\nworld" });
});

test("permission modes map to Codex's approval policies and sandbox", () => {
  const roots = ["/repo/.git"];
  expect(codexPermissions("auto", { readOnly: false, writableRoots: roots })).toMatchObject({
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: roots, networkAccess: true },
  });
  expect(codexPermissions("default", { readOnly: false, writableRoots: roots })).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user" });
  expect(codexPermissions("acceptEdits", { readOnly: false, writableRoots: roots })).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user" });
  expect(codexPermissions("bypassPermissions", { readOnly: false, writableRoots: roots })).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  // An agent with no tools of its own (the Director) only reads.
  expect(codexPermissions("bypassPermissions", { readOnly: true, writableRoots: roots })).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
});

test("Codex's items read like Claude Code's tool calls", () => {
  const t = new CodexTranslator({ sessionId: "s", toolServer: (tool) => (tool === "card_log" ? "kban" : null) });
  expect(t.toolCalls({ type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'bun test'", commandActions: [{ type: "unknown" }] })).toEqual([
    { id: "c1", name: "Bash", input: { command: "bun test" } },
  ]);
  expect(t.toolCalls({ type: "commandExecution", id: "c2", command: "cat a.txt", commandActions: [{ type: "read", path: "/r/a.txt" }] })[0]).toMatchObject({
    name: "Read",
    input: { file_path: "/r/a.txt" },
  });
  expect(
    t.toolCalls({
      type: "fileChange",
      id: "f1",
      changes: [
        { path: "/r/new.ts", kind: { type: "add" }, diff: "x\ny" },
        { path: "/r/old.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b" },
      ],
    }),
  ).toEqual([
    { id: "f1:0", name: "Write", input: { file_path: "/r/new.ts", content: "x\ny" } },
    { id: "f1:1", name: "Edit", input: { file_path: "/r/old.ts", old_string: "a", new_string: "b" } },
  ]);
  expect(t.toolCalls({ type: "dynamicToolCall", id: "d1", tool: "card_log", arguments: { text: "hi" } })[0]!.name).toBe("mcp__kban__card_log");
  expect(t.toolCalls({ type: "mcpToolCall", id: "m1", server: "github", tool: "search", arguments: {} })[0]!.name).toBe("mcp__github__search");
  expect(t.toolResults({ type: "commandExecution", id: "c1", status: "completed", exitCode: 1, aggregatedOutput: "boom" })).toEqual([{ id: "c1", text: "boom", isError: true }]);
});

test("Codex history can be read after landing removes the worker's worktree", async () => {
  const server = fakeServer((method) => {
    if (method !== "thread/read") return {};
    return { thread: { turns: [{ id: "turn-1", items: [{ type: "agentMessage", id: "a1", text: "Done" }] }] } };
  });
  const options = { env: {}, clientApp: "kban/1", sessionId: "s", toolServer: () => "kban" };
  const messages = await codexHistory("/bin/codex", "th-old", options, server.spawn);

  expect(server.spawned).toEqual([{ path: "/bin/codex", cwd: homedir() }]);
  expect(server.requests("thread/read")).toEqual([{ threadId: "th-old", includeTurns: true }]);
  expect(messages[0]).toMatchObject({ type: "assistant", message: { content: [{ type: "text", text: "Done" }] } });
  expect(server.killed()).toBe(true);
});

test("a saved thread reads as the user's messages, replies, thinking and tool calls", () => {
  const t = new CodexTranslator({ sessionId: "s", toolServer: () => "kban" });
  const messages = t.history([
    {
      id: "turn-1",
      items: [
        { type: "userMessage", id: "u1", content: [{ type: "text", text: "Fix it" }] },
        { type: "reasoning", id: "r1", summary: ["Looking"], content: [] },
        { type: "commandExecution", id: "c1", command: "ls", commandActions: [], status: "completed", exitCode: 0, aggregatedOutput: "a.txt" },
        { type: "agentMessage", id: "a1", text: "Done" },
      ],
    },
  ]);
  expect(messages.map((m: Json) => [m.type, m.message.content])).toEqual([
    ["user", "Fix it"],
    ["assistant", [{ type: "thinking", thinking: "Looking", signature: "" }]],
    ["assistant", [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }]],
    ["user", [{ type: "tool_result", tool_use_id: "c1", content: "a.txt", is_error: false }]],
    ["assistant", [{ type: "text", text: "Done" }]],
  ]);
  // Messages can be forked from: their uuids name their turn.
  expect(turnOfMessage(messages[4]!.uuid as string)).toBe("turn-1");
});

test("a session starts a thread, runs a turn per message, streams the reply and ends with a result", async () => {
  const server = fakeServer(threadAnswer);
  const prompt = inbox();
  let thread = "";
  const query = codexQuery({
    prompt: prompt.iterable,
    options: { cwd: "/repo", permissionMode: "auto", model: "codex:gpt-6", effort: "high", systemPrompt: { type: "preset", preset: "claude_code", append: "Be brief." }, env: {} } as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban-desktop/1.2.3",
    thread: { onThread: (id) => (thread = id) },
    spawn: server.spawn,
    writableRoots: ["/repo/.git"],
  });
  const out = drain(query);
  prompt.push("Hello");
  await settle();

  expect(server.spawned).toEqual([{ path: "/bin/codex", cwd: "/repo" }]);
  expect(server.requests("initialize")[0]).toMatchObject({ clientInfo: { name: "kban-desktop", version: "1.2.3" }, capabilities: { experimentalApi: true } });
  expect(server.requests("thread/start")[0]).toMatchObject({ cwd: "/repo", model: "gpt-6", developerInstructions: "Be brief.", approvalPolicy: "on-request" });
  expect(thread).toBe("th-new");
  expect(server.requests("turn/start")[0]).toMatchObject({
    threadId: "th-new",
    input: [{ type: "text", text: "Hello" }],
    model: "gpt-6",
    effort: "high",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
  });

  server.notify("item/started", { threadId: "th-new", turnId: "turn-1", item: { type: "agentMessage", id: "a1", text: "" } });
  server.notify("item/agentMessage/delta", { threadId: "th-new", turnId: "turn-1", itemId: "a1", delta: "Hi" });
  server.notify("item/completed", { threadId: "th-new", turnId: "turn-1", item: { type: "agentMessage", id: "a1", text: "Hi there" } });
  server.notify("turn/completed", { threadId: "th-new", turn: { id: "turn-1", status: "completed", durationMs: 1200 } });
  await settle();
  expect(out.messages.map((m) => m.event?.type ?? m.type)).toEqual(["message_start", "content_block_start", "content_block_delta", "assistant", "result"]);
  expect(out.messages.at(-1)).toMatchObject({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, duration_ms: 1200 });

  // The next message starts another turn, with a model switched in between.
  await (query as any).setModel("codex:gpt-6-mini");
  await (query as any).applyFlagSettings({ effortLevel: "low" });
  prompt.push("Again");
  await settle();
  expect(server.requests("turn/start")[1]).toMatchObject({ input: [{ text: "Again" }], model: "gpt-6-mini", effort: "low" });

  await query.interrupt();
  expect(server.requests("turn/interrupt")[0]).toEqual({ threadId: "th-new", turnId: "turn-1" });
  query.close();
  await out.done;
  expect(server.killed()).toBe(true);
});

test("resume and fork continue Codex's own thread", async () => {
  for (const fork of [false, true]) {
    const server = fakeServer(threadAnswer);
    const ids: string[] = [];
    const query = codexQuery({
      prompt: inbox().iterable,
      options: { cwd: "/repo", permissionMode: "auto" } as Options,
      sessionId: "s1",
      executable: "/bin/codex",
      clientApp: "kban/1",
      thread: { resume: "th-old", fork, forkAtTurn: fork ? "turn-3" : null, onThread: (id) => ids.push(id) },
      spawn: server.spawn,
      writableRoots: [],
    });
    drain(query);
    await settle();
    if (fork) {
      expect(server.requests("thread/fork")[0]).toMatchObject({ threadId: "th-old", lastTurnId: "turn-3" });
      expect(ids).toEqual(["th-new"]);
    } else {
      expect(server.requests("thread/resume")[0]).toMatchObject({ threadId: "th-old" });
      // Same thread: nothing new to store.
      expect(ids).toEqual([]);
    }
    query.close();
  }
});

test("the board's tools are dynamic tools the app runs", async () => {
  const server = fakeServer(threadAnswer);
  const logged: string[] = [];
  const board = boardMcpServer(sdk, {
    card_log: async ({ text }) => (logged.push(text), "Logged."),
    card_read: async () => "Card details",
    card_done: async () => "",
    card_follow_up: async () => "",
    ask_supervisor: async () => "",
    request_human: async () => "",
  });
  const query = codexQuery({
    prompt: inbox().iterable,
    options: { cwd: "/repo", permissionMode: "auto", mcpServers: { kban: board } } as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban/1",
    thread: { onThread: () => {} },
    spawn: server.spawn,
    writableRoots: [],
  });
  const out = drain(query);
  await settle();
  const tools = server.requests("thread/start")[0]!.dynamicTools as Json[];
  expect(tools.map((t) => t.name)).toEqual(["card_log", "card_read", "card_done", "card_follow_up", "ask_supervisor", "request_human"]);
  expect(tools[0]!.inputSchema).toMatchObject({ type: "object", properties: { text: { type: "string" } }, required: ["text"] });

  expect(await server.ask("item/tool/call", { threadId: "th-new", turnId: "t", callId: "x", tool: "card_log", arguments: { text: "Halfway" } })).toEqual({
    contentItems: [{ type: "inputText", text: "Logged." }],
    success: true,
  });
  expect(logged).toEqual(["Halfway"]);
  expect(await server.ask("item/tool/call", { threadId: "th-new", turnId: "t", callId: "r", tool: "card_read", arguments: {} })).toEqual({
    contentItems: [{ type: "inputText", text: "Card details" }],
    success: true,
  });
  // Bad arguments are refused before the tool runs.
  const bad = await server.ask("item/tool/call", { threadId: "th-new", turnId: "t", callId: "y", tool: "card_log", arguments: {} });
  expect(bad.contentItems[0].text).toContain("Invalid arguments");
  expect(logged).toEqual(["Halfway"]);

  // The call shows as Claude Code would name it.
  server.notify("item/started", { threadId: "th-new", turnId: "t", item: { type: "dynamicToolCall", id: "d1", tool: "card_log", arguments: { text: "Halfway" } } });
  await settle();
  expect(out.messages.at(-1)!.message.content[0]).toMatchObject({ type: "tool_use", name: "mcp__kban__card_log" });
  query.close();
});

test("approvals go to the PreToolUse hooks (the git guard), then to the user", async () => {
  const server = fakeServer(threadAnswer);
  const asked: [string, Json][] = [];
  let allow = true;
  const logged: string[] = [];
  const query = codexQuery({
    prompt: inbox().iterable,
    options: {
      cwd: "/repo",
      permissionMode: "default",
      canUseTool: async (name: string, input: Json) => (asked.push([name, input]), allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "no" }),
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [async (i: any) => (i.tool_input.command.startsWith("git push") ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "No pushes." } } : {})] },
        ],
        PostToolUse: [{ hooks: [async (i: any) => (logged.push(`${i.tool_name}:${i.tool_input.command}`), {})] }],
        PostToolUseFailure: [{ hooks: [async (i: any) => (logged.push(`failed ${i.tool_name}`), {})] }],
      },
    } as unknown as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban/1",
    thread: { onThread: () => {} },
    spawn: server.spawn,
    writableRoots: [],
  });
  drain(query);
  await settle();

  expect(await server.ask("item/commandExecution/requestApproval", { threadId: "th-new", turnId: "t", itemId: "c1", command: "/bin/zsh -lc 'git push'" })).toEqual({ decision: "decline" });
  expect(asked).toEqual([]);
  expect(await server.ask("item/commandExecution/requestApproval", { threadId: "th-new", turnId: "t", itemId: "c2", command: "rm -rf build", reason: "Clean up" })).toEqual({ decision: "accept" });
  expect(asked).toEqual([["Bash", { command: "rm -rf build", description: "Clean up" }]]);
  allow = false;
  server.notify("item/started", { threadId: "th-new", turnId: "t", item: { type: "fileChange", id: "f1", changes: [{ path: "/repo/a.ts", kind: { type: "update" }, diff: "" }] } });
  expect(await server.ask("item/fileChange/requestApproval", { threadId: "th-new", turnId: "t", itemId: "f1" })).toEqual({ decision: "decline" });
  expect(asked.at(-1)).toEqual(["Edit", { file_path: "/repo/a.ts" }]);

  // Finished tool calls go to the tool log.
  server.notify("item/completed", { threadId: "th-new", turnId: "t", item: { type: "commandExecution", id: "c2", command: "rm -rf build", commandActions: [], status: "completed", exitCode: 0 } });
  server.notify("item/completed", { threadId: "th-new", turnId: "t", item: { type: "commandExecution", id: "c3", command: "false", commandActions: [], status: "failed", exitCode: 1 } });
  await settle();
  expect(logged).toEqual(["Bash:rm -rf build", "failed Bash"]);
  query.close();
});

test("Codex's request_user_input is asked as AskUserQuestion, and the answers go back by question id", async () => {
  const server = fakeServer(threadAnswer);
  const asked: [string, Json][] = [];
  let reply: (input: Json) => Json = (input) => ({ behavior: "allow", updatedInput: { ...input, answers: { "Which database?": "Postgres", "Your token?": "s3cret" } } });
  const query = codexQuery({
    prompt: inbox().iterable,
    options: { cwd: "/repo", permissionMode: "default", canUseTool: async (name: string, input: Json) => (asked.push([name, input]), reply(input)) } as unknown as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban/1",
    thread: { onThread: () => {} },
    spawn: server.spawn,
    writableRoots: [],
  });
  drain(query);
  await settle();

  const questions = [
    { id: "db", header: "Database", question: "Which database?", isOther: true, isSecret: false, options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "A file" }] },
    { id: "tok", header: "Token", question: "Your token?", isOther: false, isSecret: true, options: null },
  ];
  const params = { threadId: "th-new", turnId: "t", itemId: "u1", questions, isBlocking: true, autoResolutionMs: null };
  expect(await server.ask("item/tool/requestUserInput", params)).toEqual({ answers: { db: { answers: ["Postgres"] }, tok: { answers: ["s3cret"] } } });
  expect(asked).toEqual([
    [
      "AskUserQuestion",
      {
        questions: [
          { question: "Which database?", header: "Database", options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "A file" }], multiSelect: false, isOther: true, isSecret: false },
          { question: "Your token?", header: "Token", options: [], multiSelect: false, isOther: false, isSecret: true },
        ],
      },
    ],
  ]);

  // Skipped: no answers.
  reply = () => ({ behavior: "deny", message: "skipped" });
  expect(await server.ask("item/tool/requestUserInput", params)).toEqual({ answers: {} });
  query.close();
});

test("a turn Codex refuses fails without ending the session; Codex exiting ends it with its error", async () => {
  const server = fakeServer((method) => {
    if (method === "turn/start") throw new Error("Unknown model gpt-x");
    return threadAnswer(method);
  });
  const prompt = inbox();
  const query = codexQuery({
    prompt: prompt.iterable,
    options: { cwd: "/repo", permissionMode: "auto" } as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban/1",
    thread: { onThread: () => {} },
    spawn: server.spawn,
    writableRoots: [],
  });
  const out = drain(query);
  prompt.push("Go");
  await settle();
  expect(out.messages.at(-1)).toMatchObject({ type: "result", is_error: true, result: "Unknown model gpt-x" });
  prompt.push("Again");
  await settle();
  expect(server.requests("turn/start")).toHaveLength(2);

  server.exit(1, "thread panicked\nat line 3");
  await out.done;
  expect(out.messages.at(-1)).toEqual({ type: "thrown", error: "Codex stopped: thread panicked\nat line 3" });
});

test("Codex's models are listed with their ids marked as Codex's", async () => {
  const server = fakeServer((method, params) =>
    method === "model/list"
      ? params.cursor
        ? { data: [{ id: "b", model: "gpt-b", displayName: "GPT B", hidden: false }], nextCursor: null }
        : { data: [{ id: "a", model: "gpt-a", displayName: "GPT A", hidden: false }, { id: "h", model: "gpt-h", displayName: "Hidden", hidden: true }], nextCursor: "next" }
      : {},
  );
  expect(await listCodexModels("/bin/codex", {}, "kban/1", server.spawn)).toEqual([
    { id: "codex:gpt-a", label: "GPT A", provider: "codex" },
    { id: "codex:gpt-b", label: "GPT B", provider: "codex" },
  ]);
  expect(server.killed()).toBe(true);
});

test("the plan's limits are read from a short-lived app server, only when signed in with ChatGPT", async () => {
  const limits = { rateLimits: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null } };
  const signedIn = fakeServer((method) => (method === "account/read" ? { account: { type: "chatgpt", planType: "plus" } } : method === "account/rateLimits/read" ? limits : {}));
  expect(await readCodexRateLimits("/bin/codex", {}, "kban/1", signedIn.spawn)).toEqual(limits);
  expect(signedIn.requests("account/rateLimits/read")).toEqual([{ excludeResetCreditDetails: true }]);
  expect(signedIn.killed()).toBe(true);

  for (const account of [null, { type: "apiKey" }]) {
    const other = fakeServer((method) => (method === "account/read" ? { account } : limits));
    expect(await readCodexRateLimits("/bin/codex", {}, "kban/1", other.spawn)).toBeNull();
    expect(other.requests("account/rateLimits/read")).toEqual([]);
    expect(other.killed()).toBe(true);
  }
});

test("a session passes on Codex's rate limit updates and shows nothing for them", async () => {
  const server = fakeServer(threadAnswer);
  const updates: unknown[] = [];
  const query = codexQuery({
    prompt: inbox().iterable,
    options: { cwd: "/repo", permissionMode: "auto" } as Options,
    sessionId: "s1",
    executable: "/bin/codex",
    clientApp: "kban/1",
    thread: { onThread: () => {} },
    spawn: server.spawn,
    writableRoots: [],
    onRateLimits: (update) => updates.push(update),
  });
  const out = drain(query);
  await settle();
  const update = { rateLimits: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null } } };
  server.notify("account/rateLimits/updated", update);
  await settle();
  expect(updates).toEqual([update]);
  expect(out.messages).toEqual([]);
  query.close();
});
