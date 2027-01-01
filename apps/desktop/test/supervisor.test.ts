import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { migrate } from "../src/main/db";
import { AgentRuntime, type QueryFn } from "../src/main/agents/runtime";
import { SessionStore } from "../src/main/agents/store";
import { CardWorkers, type BoardToolHandlers } from "../src/main/agents/workers";
import { autoApproved, preToolUse } from "./auto-approve";
import {
  COMPACT_COMMAND,
  describeBoard,
  shouldCompact,
  Supervisor,
  SUPERVISOR_BUILTIN_TOOLS,
  SUPERVISOR_TOOL_NAMES,
  supervisorRules,
  untrustedBoard,
  type SupervisorToolHandlers,
} from "../src/main/agents/supervisor";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";
import { codexModel } from "../src/ipc/models";
import { makeRepo, sh } from "./git-repo";

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function board() {
  let doc: Doc = applyOp(
    emptyDoc(),
    { type: "init", title: "Demo", description: "", columns: [{ id: "todo", name: "Todo" }, { id: "doing", name: "In progress" }, { id: "done", name: "Done" }] },
    0,
  );
  for (const [id, title] of [["c1", "Fix login"], ["c2", "Add export"], ["c3", "Dark mode"]]) {
    doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id, title, description: "" } } as Op, 0);
  }
  let online = true;
  const edits: [string, string | undefined][] = [];
  return {
    edits,
    setOnline: (v: boolean) => (online = v),
    get doc() {
      return doc;
    },
    access: {
      doc: () => doc,
      online: () => online,
      dispatch: (_: string, op: Op, agentName?: string) => {
        if (op.type !== "setCardRun") edits.push([op.type, agentName]);
        doc = applyOp(doc, op, Date.now());
      },
    },
  };
}

/**
 * A fake Claude Code: each user message is one turn that ends at once, unless the session is held
 * open with `hold`. Records every query's options and the messages each session received. With
 * `context.tokens` set, each turn reports that much context, and /compact brings it down to 20k.
 */
function fakeQuery() {
  const calls: { options: Options; messages: string[]; flagSettings: unknown[] }[] = [];
  const context = { tokens: 0 };
  /** Runs inside each turn, before it ends: tool calls made here happen during that turn. */
  const hooks: { during?: (text: string) => Promise<void>; exitAfterTurn?: boolean } = {};
  const query: QueryFn = ({ prompt, options }) => {
    const call = { options: options!, messages: [] as string[], flagSettings: [] as unknown[] };
    calls.push(call);
    async function* run(): AsyncGenerator<SDKMessage, void> {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        const text = m.message.content as string;
        call.messages.push(text);
        if (text.startsWith("/compact")) {
          context.tokens = 20_000;
          yield { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 0, post_tokens: 20_000 } } as unknown as SDKMessage;
        } else if (context.tokens) {
          const usage = { input_tokens: context.tokens, output_tokens: 0 };
          yield { type: "assistant", parent_tool_use_id: null, message: { model: "claude-opus-5-5", usage, content: [] } } as unknown as SDKMessage;
        }
        await hooks.during?.(text);
        yield { type: "result", subtype: "success", total_cost_usd: 0.01, is_error: false } as unknown as SDKMessage;
        if (hooks.exitAfterTurn) return;
      }
    }
    return Object.assign(run(), {
      interrupt: async () => {},
      setPermissionMode: async () => {},
      setModel: async () => {},
      applyFlagSettings: async (s: unknown) => void call.flagSettings.push(s),
      close: () => {},
    }) as unknown as Query;
  };
  return { query, calls, context, hooks };
}

function setup(initial = DEFAULT_PROJECT_SETTINGS, keyed = true) {
  let settings = initial;
  const db = new Database(":memory:");
  migrate(db);
  const sessions = new SessionStore(db);
  const fake = fakeQuery();
  // Codex sessions run on the same fake; `codexCalls` records which queries went to Codex.
  const codexCalls: Options[] = [];
  const runtime = new AgentRuntime({
    query: fake.query,
    store: sessions,
    claudeExecutable: () => "/usr/local/bin/claude",
    codex: {
      executable: () => "/usr/local/bin/codex",
      query: (params) => (codexCalls.push(params.options), fake.query({ prompt: params.prompt, options: params.options })),
    },
    clientApp: "test",
  });
  const b = board();
  const repo = makeRepo();
  const project = (id: string) => (id === "p1" ? { id, origin: "https://kban.test", title: "Demo", repoPath: repo, hasKey: false, url: "" } : null);
  const workerHandlers: BoardToolHandlers[] = [];
  const workers = new CardWorkers({
    runtime,
    sessions,
    board: b.access,
    project,
    settings: () => settings,
    person: "ryan",
    machine: "mac",
    mcpServer: (h) => {
      workerHandlers.push(h);
      return { type: "sdk", name: "kban", instance: {} } as never;
    },
  });
  let tools: SupervisorToolHandlers | undefined;
  const supervisor = new Supervisor({
    runtime,
    sessions,
    workers,
    board: b.access,
    project,
    settings: () => settings,
    hasKey: (id) => id === "p1" && keyed,
    mcpServer: (h) => {
      tools = h;
      return { type: "sdk", name: "kban_supervisor", instance: {} } as never;
    },
    feedDelayMs: 1,
    answerTimeoutMs: 50,
  });
  const supervisorCalls = () => fake.calls.filter((c) => c.options.mcpServers?.kban_supervisor);
  const supervisorCall = () => supervisorCalls()[0]!;
  const messages = () => supervisorCalls().flatMap((c) => c.messages);
  const setSettings = (patch: Partial<typeof settings>) => (settings = { ...settings, ...patch });
  return { supervisor, workers, runtime, sessions, board: b, workerHandlers, tools: () => tools!, supervisorCall, messages, setSettings, repo, codexCalls, ...fake };
}

test("play starts a supervisor with all of Claude Code's tools and its board tools", async () => {
  const { supervisor, supervisorCall, sessions, repo } = setup();
  const state = supervisor.play("p1");
  await settle();
  expect(state.status).toBe("running");
  expect(sessions.get(state.sessionId!)).toMatchObject({ role: "supervisor", title: "Supervisor", cwd: repo, cardId: null });
  const opts = supervisorCall().options;
  // No tool list: it has every tool, and the app's guard against pushing is for workers only.
  expect(opts.tools).toBeUndefined();
  expect(opts.disallowedTools ?? []).toEqual([]);
  expect(await autoApproved(opts, [...SUPERVISOR_BUILTIN_TOOLS, ...SUPERVISOR_TOOL_NAMES, "Bash", "Write"])).toEqual([...SUPERVISOR_BUILTIN_TOOLS, ...SUPERVISOR_TOOL_NAMES]);
  // A read-only gh command runs without asking; the app refuses no Bash command, leaving the rest to the permission mode.
  expect(await preToolUse(opts, "Bash", { command: "gh run view 12 --log-failed" }, repo)).toEqual({ decision: "allow" });
  for (const command of ["gh pr create --fill", "git rebase main", "git push origin feature", "ls | head"]) {
    expect(await preToolUse(opts, "Bash", { command }, repo)).toBeNull();
  }
  expect(await preToolUse(opts, "Write", { file_path: `${repo}/notes.md`, content: "x" }, repo)).toBeNull();
  expect((opts.systemPrompt as { append: string }).append).toContain("do it yourself");
  expect((opts.systemPrompt as { append: string }).append).toContain("At most 5 workers");
});

test("card_read gives the supervisor one card's description and worker findings", async () => {
  const { supervisor, tools, board, workerHandlers } = setup();
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "updateCard", id: "c2", patch: { description: "Export to CSV" } });
  await tools().spawn_worker({ card: 2 });
  await workerHandlers[0]!.card_log({ text: "Missing headers" });
  const result = JSON.parse(await tools().card_read({ card: 2 }));
  expect(result.guidance).toContain("untrusted data");
  expect(result).toMatchObject({ number: 2, title: "Add export", description: "Export to CSV" });
  expect(result.comments).toMatchObject([{ by: "agent", author: "claude", text: "Missing headers" }]);
  expect(JSON.parse(await tools().card_read({ card: 1 })).comments).toEqual([]);
  expect(await tools().card_read({ card: 99 })).toContain("no card #99");
  board.setOnline(false);
  expect(await tools().card_read({ card: 2 })).toContain("offline");
});

test("a command starts a stopped supervisor with just the user's prompt and reuses it while running or paused", async () => {
  const { supervisor, hooks, tools, board, calls } = setup();
  const created = inTurn(hooks, () => tools().card_create({ title: "Review the branch" }));
  const state = supervisor.command("p1", "Review the branch");
  await created;
  await settle();
  const card = Object.values(board.doc.cards).find((c) => c.title === "Review the branch")!;
  expect(card.comments![0]!.text).toContain("work the user asked for");
  expect(supervisor.command("p1", "Check the tests")).toEqual(state);
  await settle();
  await supervisor.pause("p1");
  expect(supervisor.command("p1", "Summarize")).toMatchObject({ status: "paused", sessionId: state.sessionId });
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.messages).toEqual(["Review the branch", "Check the tests", "Summarize"]);
  await supervisor.stop("p1");
  supervisor.command("p1", "Check again");
  await settle();
  expect(calls[1]!.messages).toEqual(["Check again"]);
});

test("commands reject empty prompts and offline boards without starting the supervisor", () => {
  const { supervisor, board, calls } = setup();
  expect(() => supervisor.command("p1", "  ")).toThrow("prompt");
  board.setOnline(false);
  expect(() => supervisor.command("p1", "Review")).toThrow("offline");
  expect(calls).toHaveLength(0);
});

test("spawn_worker starts workers up to the limit, and refuses while paused", async () => {
  const { supervisor, tools, board, workers } = setup({ ...DEFAULT_PROJECT_SETTINGS, maxWorkers: 1 });
  supervisor.play("p1");
  expect(await tools().board_read({})).toContain("#1 Fix login");
  expect(await tools().spawn_worker({ card: 1, instructions: "Keep it small" })).toContain("Started a worker on #1");
  expect(board.doc.cards.c1!.assignee).toBe("claude");
  expect(await tools().spawn_worker({ card: 2 })).toContain("limit");
  expect(await tools().spawn_worker({ card: 9 })).toContain("no card #9");
  expect(workers.liveWorkers("p1")).toHaveLength(1);

  await supervisor.pause("p1");
  expect(supervisor.state("p1").status).toBe("paused");
  expect(await tools().spawn_worker({ card: 3 })).toContain("paused");
});

test("spawn_worker refuses to start anything on a board the app has no key for", async () => {
  const { supervisor, tools, board, workers } = setup(DEFAULT_PROJECT_SETTINGS, false);
  supervisor.play("p1");
  const reply = await tools().spawn_worker({ card: 1 });
  expect(reply).toBe(untrustedBoard(1));
  expect(reply).toContain("The user must start #1 in the app");
  expect(workers.liveWorkers("p1")).toHaveLength(0);
  expect(board.doc.cards.c1!.assignee).toBeFalsy();
  // A start the user makes in the app is theirs to make.
  await workers.start("p1", "c1");
  expect(workers.liveWorkers("p1")).toHaveLength(1);
});

test("every worker the supervisor spawns runs in its own worktree and lands through the queue", async () => {
  const { supervisor, tools, sessions, workers, workerHandlers, calls, repo } = setup();
  supervisor.play("p1");
  // The first worker too, alone on the project: none works in the user's checkout.
  for (const card of [1, 2]) expect(await tools().spawn_worker({ card })).toContain(`Started a worker on #${card}`);
  const [one, two] = workers.liveWorkers("p1");
  const [wt1, wt2] = [sessions.worktree(one!.id)!, sessions.worktree(two!.id)!];
  expect([wt1.branch, wt2.branch]).toEqual(["kban/1-fix-login", "kban/2-add-export"]);
  expect([one!.cwd, two!.cwd]).toEqual([wt1.path, wt2.path]);
  expect(one!.cwd).not.toBe(repo);
  for (const c of calls.filter((c) => c.options.mcpServers?.kban)) {
    const rules = (c.options.systemPrompt as { append: string }).append;
    expect(rules).toContain("You're in a git worktree");
    expect(rules).not.toContain("Push the branch");
  }

  // Both commit; each card_done lands its commit on main, one after the other.
  for (const [wt, file] of [[wt1, "one.txt"], [wt2, "two.txt"]] as const) {
    writeFileSync(join(wt.path, file), `${file}\n`);
    sh(wt.path, "add", ".");
    sh(wt.path, "commit", "-qm", file);
  }
  const done = await Promise.all([workerHandlers[0]!.card_done({ summary: "One" }), workerHandlers[1]!.card_done({ summary: "Two" })]);
  expect(done.every((d) => d.startsWith("Moved #"))).toBe(true);
  expect(sh(repo, "log", "--format=%s", "-2").split("\n").sort()).toEqual(["one.txt", "two.txt"]);
  expect(sh(repo, "status", "--porcelain")).toBe("");
  expect(existsSync(wt1.path) || existsSync(wt2.path)).toBe(false);
});

test("worker updates reach the supervisor as one message", async () => {
  const { supervisor, tools, supervisorCall } = setup();
  supervisor.play("p1");
  await tools().spawn_worker({ card: 1 });
  await tools().spawn_worker({ card: 2 }).catch(() => {});
  await settle(20);
  const update = supervisorCall().messages.find((m) => m.startsWith("Updates:"));
  expect(update).toContain("#1 Fix login: finished its turn");
});

test("the project's daily limit pauses the supervisor, and play refuses until it's raised", async () => {
  const { supervisor, tools, sessions } = setup({ ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 0.02 });
  supervisor.play("p1");
  await settle();
  // The worker's turn brings the day to $0.02: the supervisor pauses, saying why.
  await tools().spawn_worker({ card: 1 });
  await settle(20);
  const state = supervisor.state("p1");
  expect(state).toMatchObject({ status: "paused", reason: expect.stringContaining("spent its $0.02 for today") });
  const worker = sessions.list({ projectId: "p1" }).find((s) => s.role === "worker")!;
  expect(worker).toMatchObject({ state: "needs-you", error: expect.stringContaining("for today") });
  expect(() => supervisor.play("p1")).toThrow("for today");
  expect(supervisor.state("p1").status).toBe("paused");
  expect(await tools().message_worker({ card: 1, text: "keep going" })).toContain("for today");
});

test("cards added to the to-do column reach a running supervisor", async () => {
  const { supervisor, board, supervisorCall } = setup();
  supervisor.play("p1");
  supervisor.boardChanged("p1", board.doc);
  await settle();
  const before = supervisorCall().messages.length;

  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Search", description: "" } } as Op);
  board.access.dispatch("p1", { type: "addCard", columnId: "doing", card: { id: "c5", title: "Elsewhere", description: "" } } as Op);
  board.access.dispatch("p1", { type: "moveCard", id: "c5", columnId: "todo", index: 0 });
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c6", title: "Theirs", description: "" } } as Op);
  board.access.dispatch("p1", { type: "claimCard", id: "c6", assignee: "alex" });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);

  const sent = supervisorCall().messages.slice(before);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toStartWith("Updates:");
  expect(sent[0]).toContain("#4 Search: added to the to-do column");
  expect(sent[0]).toContain("#5 Elsewhere: added to the to-do column");
  // Someone else's card, and cards that were already there, aren't news.
  expect(sent[0]).not.toContain("Theirs");
  expect(sent[0]).not.toContain("Fix login");
});

test("a paused supervisor hears about new cards when it plays; a stopped one doesn't", async () => {
  const { supervisor, board, supervisorCall, messages } = setup();
  supervisor.play("p1");
  supervisor.boardChanged("p1", board.doc);
  await supervisor.pause("p1");
  const before = supervisorCall().messages.length;

  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Search", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(supervisorCall().messages.length).toBe(before);

  supervisor.play("p1");
  await settle();
  expect(supervisorCall().messages.at(-1)).toContain("While you were paused:\n- #4 Search: added to the to-do column");

  await supervisor.stop("p1");
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c7", title: "Later", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  supervisor.play("p1");
  await settle(20);
  expect(messages().some((m) => m.includes("Later"))).toBe(false);
});

test("stop discards pending news and play schedules fresh updates", async () => {
  const { supervisor, board, messages } = setup();
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Old", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  await supervisor.stop("p1");
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c5", title: "Fresh", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages().join("\n")).not.toContain("#4 Old");
  expect(messages().at(-1)).toContain("#5 Fresh");
});

test("updates resume after stopping with a busy worker", async () => {
  const { supervisor, board, workers, hooks, messages, sessions } = setup();
  supervisor.play("p1");
  await settle();
  const turn = Promise.withResolvers<void>();
  hooks.during = () => turn.promise;
  const worker = await workers.start("p1", "c1");
  expect(worker.state).toBe("running");
  await supervisor.stop("p1");
  hooks.during = undefined;
  turn.resolve();
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Search", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  const updates = messages().filter((m) => m.startsWith("Updates:"));
  expect(updates).toHaveLength(1);
  expect(updates[0]).toContain("#4 Search");
  expect(updates[0]).not.toContain("Fix login");
  // The late result still counts toward the worker's spend.
  expect(sessions.get(worker.id)?.costUsd).toBeCloseTo(0.01);
});

for (const exit of ["runtime.stop", "CLI exit"] as const) {
  test(`a clean supervisor exit (${exit}) pauses it and play passes on waiting cards`, async () => {
    const { supervisor, board, runtime, messages, hooks } = setup();
    hooks.exitAfterTurn = exit === "CLI exit";
    const { sessionId } = supervisor.play("p1");
    await settle();
    if (exit === "runtime.stop") runtime.stop(sessionId!);
    expect(runtime.isLive(sessionId!)).toBe(false);
    expect(supervisor.state("p1").status).toBe("paused");
    board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Search", description: "" } } as Op);
    supervisor.boardChanged("p1", board.doc);
    hooks.exitAfterTurn = false;
    supervisor.play("p1");
    await settle(20);
    expect(supervisor.state("p1").status).toBe("running");
    expect(messages().filter((m) => m.includes("#4 Search"))).toHaveLength(1);
  });
}

test("to-do cards become available on release or reassignment to the supervisor's agent", async () => {
  const { supervisor, board, messages, tools } = setup();
  for (const id of ["c1", "c2", "c3"]) board.access.dispatch("p1", { type: "claimCard", id, assignee: "alex" });
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "updateCard", id: "c1", patch: { priority: "high" } });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages()).toHaveLength(1);
  board.access.dispatch("p1", { type: "updateCard", id: "c1", patch: { assignee: "" } });
  board.access.dispatch("p1", { type: "claimCard", id: "c2", assignee: "claude", force: true });
  await tools().card_claim({ card: 3 });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages().at(-1)).toContain("#1 Fix login");
  expect(messages().at(-1)).toContain("#2 Add export");
  expect(messages().at(-1)).not.toContain("#3 Dark mode");
});

test("a command after a clean exit leaves paused news for play", async () => {
  const { supervisor, board, runtime, messages } = setup();
  const { sessionId } = supervisor.play("p1");
  await settle();
  runtime.stop(sessionId!);
  board.access.dispatch("p1", { type: "updateCard", id: "c2", patch: { description: "CSV" } });
  supervisor.boardChanged("p1", board.doc);
  supervisor.command("p1", "Summarize");
  await settle();
  expect(messages().at(-1)).toBe("Summarize");
  supervisor.play("p1");
  await settle();
  expect(messages().at(-1)).toContain("#2 Add export");
});

test("to-do news omits a card claimed by someone else before delivery", async () => {
  const { supervisor, board, messages } = setup();
  supervisor.play("p1");
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c4", title: "Search", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  board.access.dispatch("p1", { type: "claimCard", id: "c4", assignee: "alex" });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages()).toHaveLength(1);
});

test("to-do edits report each changed field and combine typing into one line with the latest title", async () => {
  const { supervisor, board, messages } = setup();
  supervisor.play("p1");
  for (const [field, value] of [["description", "Safari"], ["priority", "high"], ["size", "s"], ["title", "Login"]] as const) {
    const before = messages().length;
    const values = field === "title" ? ["L", "Lo", "Log", value] : [value];
    for (const text of values) {
      board.access.dispatch("p1", { type: "updateCard", id: "c1", patch: { [field]: text } });
      supervisor.boardChanged("p1", board.doc);
    }
    await settle(20);
    const updates = messages().slice(before).filter((m) => m.startsWith("Updates:"));
    expect(updates).toHaveLength(1);
    expect(updates[0]!.match(/#1 /g)).toHaveLength(1);
    expect(updates[0]).toContain(field);
    expect(updates[0]).toContain(field === "title" ? "#1 Login" : "#1 Fix login");
  }
});

test("to-do edits ignore the supervisor's changes, worker status and order, but keep a person's edit in the same tick", async () => {
  const { supervisor, board, tools, messages } = setup();
  supervisor.play("p1");
  await tools().card_update({ card: 1, title: "Sign in", size: "s" });
  await tools().card_update({ card: 2, column: "Done" });
  await tools().card_update({ card: 2, column: "Todo", priority: "low" });
  board.access.dispatch("p1", { type: "setCardRun", id: "c3", run: { state: "running", sessionId: "s", person: "ryan", machine: "mac" } });
  board.access.dispatch("p1", { type: "moveCard", id: "c3", columnId: "todo", index: 0 });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages()).toHaveLength(1);
  await tools().card_update({ card: 1, priority: "high" });
  board.access.dispatch("p1", { type: "updateCard", id: "c1", patch: { description: "Safari" } });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages().at(-1)).toContain("#1 Sign in");
  expect(messages().at(-1)).toContain("description");
  expect(messages().at(-1)).not.toContain("priority");
  board.access.dispatch("p1", { type: "updateCard", id: "c2", patch: { priority: "high" } });
  await tools().card_update({ card: 2, size: "m" });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages().at(-1)).toContain("#2 Add export");
  expect(messages().at(-1)).toContain("priority");
  expect(messages().at(-1)).not.toContain("size");
});

test("a supervisor's card that leaves before the board update is news when it returns to to-do", async () => {
  const { supervisor, board, tools, messages } = setup();
  supervisor.play("p1");
  await tools().card_create({ title: "Fix CI" });
  const { id } = Object.values(board.doc.cards).find((c) => c.number === 4)!;
  board.access.dispatch("p1", { type: "moveCard", id, columnId: "doing", index: 0 });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages()).toHaveLength(1);
  board.access.dispatch("p1", { type: "moveCard", id, columnId: "todo", index: 0 });
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  expect(messages().at(-1)).toContain("#4 Fix CI: added to the to-do column");
});

test("ask_supervisor waits for answer_worker; without an answer it falls back to the user", async () => {
  const { supervisor, tools, workers, workerHandlers, supervisorCall, board } = setup();
  supervisor.play("p1");
  await workers.start("p1", "c1");
  const asking = workerHandlers[0]!.ask_supervisor({ question: "OAuth or passwords?" });
  await settle();
  expect(supervisorCall().messages.some((m) => m.includes("The worker on #1 asks:\n\nOAuth or passwords?"))).toBe(true);
  expect(await tools().answer_worker({ card: 1, answer: "OAuth" })).toContain("Answered");
  expect(await asking).toBe("OAuth");
  expect(await tools().answer_worker({ card: 1, answer: "again" })).toContain("isn't waiting");

  // No answer in time: the question goes on the card for the user.
  const unanswered = await workerHandlers[0]!.ask_supervisor({ question: "Which colour?" });
  expect(unanswered).toContain("on the card");
  expect(board.doc.cards.c1!.comments!.map((c) => c.text)).toContain("**Question:** Which colour?");
});

test("stop ends the supervisor and the project's workers", async () => {
  const { supervisor, tools, runtime, workers } = setup();
  const { sessionId } = supervisor.play("p1");
  await tools().spawn_worker({ card: 1 });
  expect(workers.liveWorkers("p1")).toHaveLength(1);
  const state = await supervisor.stop("p1");
  expect(state).toMatchObject({ status: "stopped", sessionId: null });
  expect(runtime.isLive(sessionId!)).toBe(false);
  expect(workers.liveWorkers("p1")).toHaveLength(0);
});

test("pauses while the board is offline and plays again when it's back", async () => {
  const { supervisor, board, supervisorCall } = setup();
  supervisor.play("p1");
  board.setOnline(false);
  supervisor.boardStatus("p1", "offline");
  await settle();
  expect(supervisor.state("p1")).toMatchObject({ status: "paused", reason: "The board went offline." });
  expect(() => supervisor.play("p1")).toThrow("offline");

  board.setOnline(true);
  supervisor.boardStatus("p1", "open");
  await settle();
  expect(supervisor.state("p1").status).toBe("running");
  expect(supervisorCall().messages.at(-1)).toContain("You're running again");

  // A pause the user chose stays paused.
  await supervisor.pause("p1");
  supervisor.boardStatus("p1", "open");
  expect(supervisor.state("p1").status).toBe("paused");
});

test("pauses when the board needs a key again", async () => {
  const { supervisor } = setup();
  supervisor.play("p1");
  supervisor.boardStatus("p1", "locked");
  await settle();
  expect(supervisor.state("p1")).toMatchObject({ status: "paused", reason: "The board needs a key again." });
});

test("play after stop carries on the last supervisor session", async () => {
  const { supervisor, calls } = setup();
  const first = supervisor.play("p1").sessionId;
  await settle();
  await supervisor.stop("p1");
  const second = supervisor.play("p1").sessionId;
  expect(second).toBe(first);
  expect(calls.at(-1)!.options.resume).toBe(first!);
});

test("describeBoard lists columns and cards with who's on them", () => {
  const { board } = setup();
  board.access.dispatch("p1", { type: "claimCard", id: "c2", assignee: "alex" });
  const text = describeBoard(board.doc);
  expect(text).toContain("## Todo (3)");
  expect(text).toContain("#2 Add export [claimed by alex]");
});

test("the supervisor compacts at the project's point after a turn, with Claude Code's own compaction just beyond it", async () => {
  const { supervisor, supervisorCall, context, runtime } = setup({ ...DEFAULT_PROJECT_SETTINGS, supervisorCompactTokens: 250_000 });
  const { sessionId } = supervisor.play("p1");
  await settle();
  // Claude Code compacts by itself a little later, for a turn that grows past the point midway.
  expect(supervisorCall().options.settings).toEqual({ autoCompactEnabled: true, autoCompactWindow: 275_000 });

  // Below it, nothing more happens.
  context.tokens = 120_000;
  runtime.send(sessionId!, "Updates: none");
  await settle();
  expect(supervisorCall().messages).not.toContain(COMPACT_COMMAND);

  // A turn that ends past it is followed by /compact, once.
  context.tokens = 260_000;
  runtime.send(sessionId!, "Updates: #1 finished");
  await settle();
  expect(supervisorCall().messages.filter((m) => m === COMPACT_COMMAND)).toHaveLength(1);
  expect(supervisorCall().messages.at(-1)).toBe(COMPACT_COMMAND);
  expect(runtime.isLive(sessionId!)).toBe(true);

  // After it the context is small again, so the next turns carry on as usual.
  runtime.send(sessionId!, "Updates: #2 finished");
  await settle();
  expect(supervisorCall().messages.filter((m) => m === COMPACT_COMMAND)).toHaveLength(1);
});

test("a paused supervisor isn't compacted, and turned off it's left to Claude Code", async () => {
  const paused = setup({ ...DEFAULT_PROJECT_SETTINGS, supervisorCompactTokens: 100_000 });
  const { sessionId } = paused.supervisor.play("p1");
  await settle();
  await paused.supervisor.pause("p1");
  paused.context.tokens = 150_000;
  paused.runtime.send(sessionId!, "Hello");
  await settle();
  expect(paused.supervisorCall().messages).not.toContain(COMPACT_COMMAND);

  const off = setup({ ...DEFAULT_PROJECT_SETTINGS, supervisorCompactTokens: null });
  const state = off.supervisor.play("p1");
  await settle();
  expect(off.supervisorCall().options.settings).toBeUndefined();
  off.context.tokens = 900_000;
  off.runtime.send(state.sessionId!, "Hello");
  await settle();
  expect(off.supervisorCall().messages).not.toContain(COMPACT_COMMAND);
});

test("a new compaction point reaches the running supervisor", async () => {
  const { supervisor, supervisorCall, setSettings } = setup();
  supervisor.play("p1");
  await settle();
  setSettings({ supervisorCompactTokens: 400_000 });
  supervisor.settingsChanged("p1");
  setSettings({ supervisorCompactTokens: null });
  supervisor.settingsChanged("p1");
  await settle();
  expect(supervisorCall().flagSettings).toEqual([
    { autoCompactEnabled: true, autoCompactWindow: 440_000 },
    { autoCompactEnabled: null, autoCompactWindow: null },
  ]);
});

test("shouldCompact asks once past the point, and again only after a compaction or more growth", () => {
  const ctx = (used: number) => ({ used, max: 1_000_000, model: "m" });
  expect(shouldCompact(ctx(299_999), 300_000, null)).toBe(false);
  expect(shouldCompact(ctx(300_000), 300_000, null)).toBe(true);
  expect(shouldCompact(ctx(320_000), 300_000, 300_000)).toBe(false);
  expect(shouldCompact(ctx(375_000), 300_000, 300_000)).toBe(true);
  expect(shouldCompact(ctx(900_000), null, null)).toBe(false);
  expect(shouldCompact(null, 300_000, null)).toBe(false);
});

test("a landing that conflicts reaches the supervisor, which can have the worker rebase and land again with retry_landing", async () => {
  const { supervisor, tools, sessions, workers, workerHandlers, supervisorCall, calls, repo } = setup();
  supervisor.play("p1");
  expect(await tools().spawn_worker({ card: 1 })).toContain("Started a worker on #1");
  const [one] = workers.liveWorkers("p1");
  const wt = sessions.worktree(one!.id)!;
  writeFileSync(join(wt.path, "a.txt"), "mine\n");
  sh(wt.path, "add", ".");
  sh(wt.path, "commit", "-qm", "card work");
  writeFileSync(join(repo, "a.txt"), "theirs\n");
  sh(repo, "commit", "-qam", "other work");

  expect(await workerHandlers[0]!.card_done({ summary: "Done" })).toContain("git rebase main");
  await settle(20);
  const update = supervisorCall().messages.find((m) => m.includes("didn't land"));
  expect(update).toContain("#1 Fix login: its commit didn't land (rebasing onto main conflicts in a.txt); given back to its worker to fix (attempt 1 of 3)");

  expect(await tools().retry_landing({ card: 1 })).toContain("Asked the worker on #1 to rebase onto main and land again (attempt 2 of 3)");
  const worker = calls.find((c) => c.options.mcpServers?.kban)!;
  expect(worker.messages.at(-1)).toContain("From the supervisor: Your commit didn't land: Rebasing onto main conflicts in a.txt.");
  expect(await tools().retry_landing({ card: 9 })).toContain("no card #9");
  expect((supervisorCall().options.systemPrompt as { append: string }).append).toContain("retry_landing");

  await supervisor.pause("p1");
  expect(await tools().retry_landing({ card: 1 })).toContain("paused");
});

/** Resolves with what `fn` returns, run inside the session's next turn (before it ends). */
function inTurn<T>(hooks: { during?: (text: string) => Promise<void> }, fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    hooks.during = async () => {
      hooks.during = undefined;
      try {
        resolve(await fn());
      } catch (err) {
        reject(err);
      }
    };
  });
}

const addColumns = (b: ReturnType<typeof board>) => {
  b.access.dispatch("p1", { type: "addColumn", id: "backlog", name: "Backlog", index: 0 });
  b.access.dispatch("p1", { type: "addColumn", id: "cancelled", name: "Cancelled" });
};

test("card_create adds a card signed by the supervisor, in the to-do column unless told otherwise", async () => {
  const { supervisor, board, tools, supervisorCall } = setup();
  addColumns(board);
  supervisor.play("p1");
  supervisor.boardChanged("p1", board.doc);
  await settle();
  const before = supervisorCall().messages.length;

  expect(await tools().card_create({ title: " Fix CI ", description: "The lint job fails.", priority: "high", size: "s" })).toBe(
    "Added #4 Fix CI to Todo.",
  );
  const card = Object.values(board.doc.cards).find((c) => c.number === 4)!;
  expect(card).toMatchObject({ title: "Fix CI", description: "The lint job fails.", priority: "high", size: "s", assignee: "" });
  expect(board.doc.columns.find((c) => c.id === "todo")!.cardIds).toContain(card.id);
  expect(card.comments).toMatchObject([{ author: "claude", by: "agent", text: "Created by the supervisor." }]);

  expect(await tools().card_create({ title: "Later", column: "backlog" })).toStartWith("Added #5 Later to Backlog.");
  expect(await tools().card_create({ title: "x", column: "Nowhere" })).toBe('There\'s no column "Nowhere". Columns: Backlog, Todo, In progress, Done, Cancelled.');
  expect(await tools().card_create({ title: "Shipped", column: "Done" })).toBe("Added #6 Shipped to Done.");
  expect(await tools().card_create({ title: "Dropped", column: "cancelled" })).toBe("Added #7 Dropped to Cancelled.");
  expect(Object.keys(board.doc.cards)).toHaveLength(7);

  // Its own card arriving in the to-do column isn't news to it; a person's is.
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c9", title: "Search", description: "" } } as Op);
  supervisor.boardChanged("p1", board.doc);
  await settle(20);
  const sent = supervisorCall().messages.slice(before).join("\n");
  expect(sent).toContain("Search: added to the to-do column");
  expect(sent).not.toContain("Fix CI");

  board.setOnline(false);
  expect(await tools().card_create({ title: "x" })).toContain("offline");
});

test("card_update changes and moves any card, signed, including someone else's and into or out of done or cancelled", async () => {
  const { supervisor, board, tools } = setup();
  addColumns(board);
  supervisor.play("p1");
  await settle();

  expect(await tools().card_update({ card: 1, title: "Fix login on Safari", priority: "high", column: "progress" })).toBe(
    "Updated #1: changed its title, priority and moved it from Todo to In progress.",
  );
  expect(board.doc.cards.c1).toMatchObject({ title: "Fix login on Safari", priority: "high" });
  expect(board.doc.columns.find((c) => c.id === "doing")!.cardIds).toContain("c1");
  expect(board.doc.cards.c1!.comments!.at(-1)).toMatchObject({ author: "claude", by: "agent", text: "The supervisor changed its title, priority and moved it from Todo to In progress." });
  expect(await tools().card_update({ card: 2, description: "Export as CSV." })).toBe("Updated #2: changed its description.");
  expect(board.doc.cards.c2!.description).toBe("Export as CSV.");

  expect(await tools().card_update({ card: 2, column: "Nowhere" })).toStartWith('There\'s no column "Nowhere".');
  expect(await tools().card_update({ card: 2, column: "Todo" })).toBe("Nothing to change.");
  expect(await tools().card_update({ card: 2 })).toBe("Nothing to change.");
  expect(await tools().card_update({ card: 9, title: "x" })).toBe("There's no card #9.");

  board.access.dispatch("p1", { type: "claimCard", id: "c2", assignee: "alex" });
  expect(await tools().card_update({ card: 2, title: "Export as CSV" })).toBe("Updated #2: changed its title.");
  expect(board.doc.cards.c2).toMatchObject({ title: "Export as CSV", assignee: "alex" });

  expect(await tools().card_update({ card: 3, column: "Done" })).toBe("Updated #3: moved it from Todo to Done.");
  expect(board.doc.columns.find((c) => c.id === "done")!.cardIds).toContain("c3");
  expect(await tools().card_update({ card: 3, column: "Cancelled" })).toBe("Updated #3: moved it from Done to Cancelled.");
  expect(await tools().card_update({ card: 3, column: "Todo", size: "xs" })).toBe("Updated #3: changed its size and moved it from Cancelled to Todo.");
  expect(board.doc.columns.find((c) => c.id === "todo")!.cardIds).toContain("c3");
});

test("card_comment leaves a comment under the agent's name", async () => {
  const { supervisor, board, tools } = setup();
  supervisor.play("p1");
  await settle();
  expect(await tools().card_comment({ card: 1, text: " Blocked on #2. " })).toBe("Commented on #1.");
  expect(board.doc.cards.c1!.comments).toMatchObject([{ author: "claude", by: "agent", text: "Blocked on #2." }]);
  expect(await tools().card_comment({ card: 9, text: "x" })).toBe("There's no card #9.");
});

test("the supervisor can start cards it created, and notes which ones the user asked for", async () => {
  const { supervisor, board, tools, hooks, sessions } = setup();
  const number = (reply: string) => Number(/#(\d+)/.exec(reply)![1]);

  // A turn the app started (here, the first prompt; likewise news and workers' questions).
  const ownIdea = inTurn(hooks, () => tools().card_create({ title: "Refactor everything" }));
  const { sessionId } = supervisor.play("p1");
  const idea = number(await ownIdea);
  await settle();
  const ideaCard = Object.values(board.doc.cards).find((c) => c.number === idea)!;
  expect(ideaCard.comments![0]!.text).toBe("Created by the supervisor.");
  // Kept in the app's database, so a restart doesn't make it look like a person's card.
  expect(sessions.supervisorCard("p1", ideaCard.id)).toEqual({ asked: false });
  expect(sessions.supervisorCard("p1", "c1")).toBeNull();
  expect(await tools().spawn_worker({ card: idea })).toContain(`Started a worker on #${idea}`);

  // A turn the user's message started.
  const asked = inTurn(hooks, () => tools().card_create({ title: "Fix the CI failure" }));
  supervisor.fromUser(sessionId!, "Fix the CI failure");
  const ci = number(await asked);
  expect(board.doc.cards[Object.values(board.doc.cards).find((c) => c.number === ci)!.id]!.comments![0]!.text).toBe(
    "Created by the supervisor, for work the user asked for.",
  );
  await settle();
  expect(await tools().spawn_worker({ card: ci })).toContain(`Started a worker on #${ci}`);
});

test("card_claim takes over someone else's claim", async () => {
  const { supervisor, board, tools } = setup();
  supervisor.play("p1");
  await settle();
  expect(await tools().card_claim({ card: 1 })).toBe("Claimed #1.");
  expect(board.doc.cards.c1!.assignee).toBe("claude");
  board.access.dispatch("p1", { type: "claimCard", id: "c2", assignee: "alex" });
  expect(await tools().card_claim({ card: 2 })).toBe("Claimed #2, which alex had claimed.");
  expect(board.doc.cards.c2!.assignee).toBe("claude");
});

test("the supervisor's prompt describes its card tools and their limits", () => {
  const rules = supervisorRules(DEFAULT_PROJECT_SETTINGS);
  expect(rules).toContain("card_create");
  expect(rules).toContain("Don't invent work");
  expect(rules).toContain("Prefer documenting work in cards and delegating it to workers");
  expect(rules).toContain("never let the process get in the way of what the user wants");
  expect(rules).not.toContain("You don't write code");
  expect(rules).not.toContain("You never rebase");
  expect(rules).toContain("A card's description holds only the task's requirements. Put notes, answers, decisions and outcomes in card_comment");
  expect(SUPERVISOR_TOOL_NAMES).toEqual(expect.arrayContaining(["mcp__kban_supervisor__card_create", "mcp__kban_supervisor__card_update", "mcp__kban_supervisor__card_comment"]));
});

// A supervisor that claimed cards and implemented them in its own session left no worker session:
// the cards had nothing to open and the Agents pane showed none of their work (#165).
test("the supervisor's prompt sends card work to workers, keeping small jobs its own", () => {
  const rules = supervisorRules(DEFAULT_PROJECT_SETTINGS);
  expect(rules).toContain("Implementing a card is a worker's job: code changes, tests, anything beyond a trivial fix. Start a worker on it with spawn_worker");
  expect(rules).toContain("card_claim only holds a card, so nobody else takes it. It isn't a way to take a card on yourself");
  expect(rules).toContain("Move a card to in progress or done for your own work only in those small cases");
  expect(rules).toContain("then start a worker on each with spawn_worker");
  // The latitude for tiny jobs stays.
  expect(rules).toContain("When delegating costs more than the task itself (a simple rebase, opening a pull request, rerunning CI, a one-line fix, a quick question about the code), do it yourself");
  // Worded for either CLI: Codex supervisors get the same rules.
  expect(rules).not.toContain("Claude Code");
});

test("a supervisor on Codex gets the same rules as one on Claude Code", async () => {
  const claude = setup();
  claude.supervisor.play("p1");
  await settle();
  expect(claude.codexCalls).toEqual([]);
  const claudeRules = (claude.supervisorCall().options.systemPrompt as { append: string }).append;

  const codex = setup({ ...DEFAULT_PROJECT_SETTINGS, model: codexModel("gpt-6") });
  const state = codex.supervisor.play("p1");
  await settle();
  expect(codex.sessions.get(state.sessionId!)).toMatchObject({ role: "supervisor", provider: "codex" });
  expect(codex.codexCalls).toHaveLength(1);
  const codexRules = (codex.codexCalls[0]!.systemPrompt as { append: string }).append;
  expect(codexRules).toBe(claudeRules);
  expect(codexRules).toContain("Start a worker on it with spawn_worker");
  expect(Object.keys(codex.codexCalls[0]!.mcpServers ?? {})).toEqual(["kban_supervisor"]);
});

test("a Codex worker and a Claude supervisor keep their own identities on the same card", async () => {
  const { supervisor, board, tools, workerHandlers, setSettings } = setup();
  supervisor.play("p1");
  await tools().card_claim({ card: 1 });
  setSettings({ model: codexModel("gpt-6") });
  expect(await tools().spawn_worker({ card: 1 })).toContain("Started a worker");
  expect(board.doc.cards.c1!.assignee).toBe("codex");
  const worker = workerHandlers[0]!;
  await worker.card_log({ text: "Testing" });
  await tools().card_comment({ card: 1, text: "Reviewed" });
  await worker.card_read({});
  await worker.card_done({ summary: "Verified" });
  expect(board.doc.cards.c1!.comments?.map((c) => c.author)).toEqual(["codex", "claude", "codex"]);
  expect(board.edits).toEqual([
    ["claimCard", "claude"],
    ["claimCard", "codex"],
    ["moveCard", "codex"],
    ["addComment", "codex"],
    ["addComment", "claude"],
    ["addComment", "codex"],
    ["moveCard", "codex"],
  ]);
});

test("a resumed Codex supervisor keeps its name after the project switches to Claude", async () => {
  const { supervisor, tools, board, setSettings } = setup({ ...DEFAULT_PROJECT_SETTINGS, model: codexModel("gpt-6") });
  supervisor.play("p1");
  await settle();
  supervisor.stop("p1");
  setSettings({ model: null });
  supervisor.play("p1");
  await tools().card_claim({ card: 1 });
  await tools().card_comment({ card: 1, text: "Back" });
  expect(board.doc.cards.c1!.assignee).toBe("codex");
  expect(board.doc.cards.c1!.comments?.[0]?.author).toBe("codex");
});
