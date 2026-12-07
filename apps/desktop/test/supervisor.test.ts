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
import { COMPACT_COMMAND, describeBoard, shouldCompact, Supervisor, SUPERVISOR_BUILTIN_TOOLS, SUPERVISOR_TOOL_NAMES, SUPERVISOR_TOOLS, untrustedBoard, type SupervisorToolHandlers } from "../src/main/agents/supervisor";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";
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
  return {
    setOnline: (v: boolean) => (online = v),
    get doc() {
      return doc;
    },
    access: {
      doc: () => doc,
      online: () => online,
      dispatch: (_: string, op: Op) => {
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
        yield { type: "result", subtype: "success", total_cost_usd: 0.01, is_error: false } as unknown as SDKMessage;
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
  return { query, calls, context };
}

function setup(initial = DEFAULT_PROJECT_SETTINGS, keyed = true) {
  let settings = initial;
  const db = new Database(":memory:");
  migrate(db);
  const sessions = new SessionStore(db);
  const fake = fakeQuery();
  const runtime = new AgentRuntime({ query: fake.query, store: sessions, claudeExecutable: () => "/usr/local/bin/claude", clientApp: "test" });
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
    agentName: "claude",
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
    agentName: "claude",
    mcpServer: (h) => {
      tools = h;
      return { type: "sdk", name: "kban_supervisor", instance: {} } as never;
    },
    feedDelayMs: 1,
    answerTimeoutMs: 50,
  });
  const supervisorCall = () => fake.calls.find((c) => Object.keys(c.options.mcpServers ?? {}).includes("kban_supervisor"))!;
  const setSettings = (patch: Partial<typeof settings>) => (settings = { ...settings, ...patch });
  return { supervisor, workers, runtime, sessions, board: b, workerHandlers, tools: () => tools!, supervisorCall, setSettings, repo, ...fake };
}

test("play starts a read-only supervisor with its board tools", async () => {
  const { supervisor, supervisorCall, sessions, repo } = setup();
  const state = supervisor.play("p1");
  await settle();
  expect(state.status).toBe("running");
  expect(sessions.get(state.sessionId!)).toMatchObject({ role: "supervisor", title: "Supervisor", cwd: repo, cardId: null });
  const opts = supervisorCall().options;
  expect(opts.tools).toEqual(SUPERVISOR_TOOLS);
  expect(await autoApproved(opts, [...SUPERVISOR_BUILTIN_TOOLS, ...SUPERVISOR_TOOL_NAMES, "Bash", "Write"])).toEqual([...SUPERVISOR_BUILTIN_TOOLS, ...SUPERVISOR_TOOL_NAMES]);
  // Bash runs a read-only gh command without asking, and nothing else.
  expect(await preToolUse(opts, "Bash", { command: "gh run view 12 --log-failed" }, repo)).toEqual({ decision: "allow" });
  expect(await preToolUse(opts, "Bash", { command: "gh pr merge 3" }, repo)).toMatchObject({ decision: "deny", reason: expect.stringContaining("Blocked by the kban app") });
  expect(await preToolUse(opts, "Bash", { command: "ls" }, repo)).toMatchObject({ decision: "deny" });
  expect((opts.systemPrompt as { append: string }).append).toContain("read-only gh command");
  expect((opts.systemPrompt as { append: string }).append).toContain("At most 5 workers");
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
  const { supervisor, board, supervisorCall } = setup();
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
  await settle(20);
  expect(supervisorCall().messages.some((m) => m.includes("Later"))).toBe(false);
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
  expect(board.doc.cards.c1!.description).toContain("**Question:** Which colour?");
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
