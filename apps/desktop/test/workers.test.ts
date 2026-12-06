import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { migrate } from "../src/main/db";
import { AgentRuntime, type QueryFn } from "../src/main/agents/runtime";
import { SessionStore } from "../src/main/agents/store";
import { autoApproved } from "./auto-approve";
import { BOARD_TOOL_NAMES, boardTools, CardWorkers, type BoardToolHandlers } from "../src/main/agents/workers";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";

const settle = () => new Promise((r) => setTimeout(r, 5));

/** A board with Todo / In progress / Done and one card. */
function board() {
  let doc: Doc = applyOp(
    emptyDoc(),
    { type: "init", title: "Demo", description: "", columns: [{ id: "todo", name: "Todo" }, { id: "doing", name: "In progress" }, { id: "done", name: "Done" }] },
    0,
  );
  doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id: "c1", title: "Fix login", description: "It loops." } } as Op, 0);
  const ops: Op[] = [];
  let online = true;
  return {
    ops,
    setOnline: (v: boolean) => (online = v),
    get doc() {
      return doc;
    },
    access: {
      doc: () => doc,
      online: () => online,
      dispatch: (_: string, op: Op) => {
        ops.push(op);
        doc = applyOp(doc, op, Date.now());
      },
    },
  };
}

/** Each user message: one turn, optionally calling a board tool first. */
function fakeQuery(toolCall?: { name: keyof BoardToolHandlers; args: Record<string, string> }) {
  const calls: { options: Options; handlers?: BoardToolHandlers }[] = [];
  let handlers: BoardToolHandlers | undefined;
  const query: QueryFn = ({ prompt, options }) => {
    calls.push({ options: options! });
    async function* run(): AsyncGenerator<SDKMessage, void> {
      for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
        if (toolCall && handlers) await handlers[toolCall.name](toolCall.args as never);
        yield { type: "result", subtype: "success", total_cost_usd: 0.05, is_error: false } as unknown as SDKMessage;
      }
    }
    return Object.assign(run(), { interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, close: () => {} }) as unknown as Query;
  };
  return { query, calls, capture: (h: BoardToolHandlers) => (handlers = h) };
}

function setup(toolCall?: Parameters<typeof fakeQuery>[0], repoPath = "/repo", settings = DEFAULT_PROJECT_SETTINGS) {
  const allHandlers: BoardToolHandlers[] = [];
  const db = new Database(":memory:");
  migrate(db);
  const sessions = new SessionStore(db);
  const fake = fakeQuery(toolCall);
  const runtime = new AgentRuntime({ query: fake.query, store: sessions, claudeExecutable: () => "/usr/local/bin/claude", clientApp: "test" });
  const b = board();
  const workers = new CardWorkers({
    runtime,
    sessions,
    board: b.access,
    project: (id) => (id === "p1" ? { id, origin: "https://kban.test", title: "Demo", repoPath, hasKey: false, url: "" } : null),
    settings: () => settings,
    agentName: "claude",
    person: "ryan",
    machine: "mac",
    mcpServer: (handlers) => {
      fake.capture(handlers);
      allHandlers.push(handlers);
      return { type: "sdk", name: "kban", instance: {} } as never;
    },
  });
  return { workers, runtime, sessions, board: b, allHandlers, ...fake };
}

test("starting claims the card, moves it to in progress and sends the card as the first message", async () => {
  const { workers, board, calls } = setup();
  const session = await workers.start("p1", "c1");
  await settle();
  expect(board.doc.cards.c1!.assignee).toBe("claude");
  expect(board.doc.columns.find((c) => c.id === "doing")!.cardIds).toContain("c1");
  expect(session).toMatchObject({ cardId: "c1", cwd: "/repo", title: "#1 Fix login", role: "worker" });

  const opts = calls[0]!.options;
  expect(await autoApproved(opts, [...BOARD_TOOL_NAMES, "Bash"])).toEqual(BOARD_TOOL_NAMES);
  expect(Object.keys(opts.mcpServers!)).toEqual(["kban"]);
  expect((opts.systemPrompt as { append: string }).append).toContain("exactly one git commit");
  expect((opts.systemPrompt as { append: string }).append).toContain("Don't push.");

  // A second start returns the running session instead of starting another.
  expect((await workers.start("p1", "c1")).id).toBe(session.id);
  expect(calls).toHaveLength(1);
});

test("the card's run badge follows the session", async () => {
  const { workers, board } = setup();
  const session = await workers.start("p1", "c1");
  await settle();
  const runs = board.ops.filter((o) => o.type === "setCardRun");
  expect(runs.map((o) => (o as Extract<Op, { type: "setCardRun" }>).run?.state)).toEqual(["running", "idle"]);
  expect(board.doc.cards.c1!.run).toMatchObject({ state: "idle", sessionId: session.id, machine: "mac", person: "ryan" });
});

test("refuses when offline, or when someone else claimed the card (unless forced)", async () => {
  const a = setup();
  a.board.setOnline(false);
  await expect(a.workers.start("p1", "c1")).rejects.toThrow("offline");

  const b = setup();
  b.board.access.dispatch("p1", { type: "claimCard", id: "c1", assignee: "alex" });
  await expect(b.workers.start("p1", "c1")).rejects.toThrow("claimed by alex");
  expect((await b.workers.start("p1", "c1", { force: true })).cardId).toBe("c1");
  await expect(b.workers.start("p1", "nope")).rejects.toThrow("isn't on the board");
});

test("a worker that fails to start leaves the card unclaimed, where it was", async () => {
  const { workers, runtime, board } = setup();
  runtime.start = () => {
    throw new Error("No Claude Code");
  };
  await expect(workers.start("p1", "c1")).rejects.toThrow("No Claude Code");
  expect(board.doc.cards.c1!.assignee ?? "").toBe("");
  expect(board.doc.columns.find((c) => c.id === "todo")!.cardIds).toContain("c1");
  expect(board.ops).toEqual([]);
});

test("card_done logs the summary and moves the card to done", async () => {
  const { workers, board } = setup({ name: "card_done", args: { summary: "Fixed in abc123" } });
  await workers.start("p1", "c1");
  await settle();
  expect(board.doc.columns.find((c) => c.id === "done")!.cardIds).toContain("c1");
  expect(board.doc.cards.c1!.description).toMatch(/claude — done:\*\* Fixed in abc123/);
});

test("card_follow_up adds a to-do card assigned to the user and notes it on the worker's card", async () => {
  const { workers, board, calls } = setup({ name: "card_follow_up", args: { title: "Deploy the login fix", description: "Run `bun run deploy`." } });
  await workers.start("p1", "c1");
  await settle();
  expect((calls[0]!.options.systemPrompt as { append: string }).append).toContain("card_follow_up");
  const added = Object.values(board.doc.cards).find((c) => c.title === "Deploy the login fix")!;
  expect(added).toMatchObject({ number: 2, assignee: "ryan" });
  expect(added.description).toBe("Run `bun run deploy`.\n\nFollow-up from #1 Fix login.");
  expect(board.doc.columns.find((c) => c.id === "todo")!.cardIds).toContain(added.id);
  expect(board.doc.cards.c1!.description).toContain("Follow-up for ryan: #2 Deploy the login fix");
});

test("request_human puts the question on the card and leaves the session needing the user", async () => {
  const { workers, sessions, board } = setup({ name: "request_human", args: { question: "Which login flow?" } });
  const s = await workers.start("p1", "c1");
  await settle();
  expect(board.doc.cards.c1!.description).toContain("**Question:** Which login flow?");
  expect(sessions.get(s.id)!.state).toBe("needs-you");
  expect(board.doc.cards.c1!.run!.state).toBe("needs-you");
});

test("ask_supervisor goes to the supervisor when there is one, else to the user", async () => {
  const { runtime, sessions, board } = setup();
  const base = {
    runtime,
    sessions,
    board: board.access,
    project: () => null,
    settings: () => DEFAULT_PROJECT_SETTINGS,
    agentName: "claude",
    person: "",
    machine: "",
    mcpServer: () => ({}) as never,
    projectId: "p1",
    cardId: "c1",
    sessionId: () => "s1",
  };
  const withSupervisor = boardTools({ ...base, askSupervisor: async (_p, _c, q) => `Use OAuth (${q})` });
  expect(await withSupervisor.ask_supervisor({ question: "which?" })).toBe("Use OAuth (which?)");
  const without = boardTools(base);
  expect(await without.ask_supervisor({ question: "which?" })).toContain("End your turn");
  board.setOnline(false);
  expect(await without.card_log({ text: "x" })).toContain("offline");
});

test("a second worker gets its own worktree, and card_done lands its commit", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  const repo = mkdtempSync(join(tmpdir(), "kban-workers-"));
  const sh = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
  try {
    sh(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "start");

    const { workers, board, sessions, allHandlers, calls } = setup(undefined, repo);
    board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c2", title: "Second card", description: "" } } as Op);
    const first = await workers.start("p1", "c1");
    await settle();
    expect(first.cwd).toBe(repo);
    expect(sessions.worktree(first.id)).toBeNull();

    const second = await workers.start("p1", "c2");
    await settle();
    const wt = sessions.worktree(second.id)!;
    expect(wt).toMatchObject({ branch: "kban/2-second-card", target: "main" });
    expect(second.cwd).toBe(wt.path);
    expect((calls[1]!.options.systemPrompt as { append: string }).append).toContain("worktree on branch kban/2-second-card");

    // Without a commit, it can't land: the user is asked.
    expect(await allHandlers[1]!.card_done({ summary: "Done" })).toContain("didn't land");
    expect(board.doc.cards.c2!.description).toContain("Landing failed");

    writeFileSync(join(wt.path, "b.txt"), "b\n");
    sh(wt.path, "add", ".");
    sh(wt.path, "commit", "-qm", "second card");
    expect(await allHandlers[1]!.card_done({ summary: "Added b" })).toContain("Moved #2");
    expect(sh(repo, "log", "--format=%s", "-1")).toBe("second card");
    expect(existsSync(wt.path)).toBe(false);
    expect(sessions.worktree(second.id)).toBeNull();
    expect(board.doc.cards.c2!.description).toMatch(/Added b\n\nLanded [0-9a-f]{7}\./);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("won't start more workers than the project allows", async () => {
  const { workers, board } = setup(undefined, "/repo", { ...DEFAULT_PROJECT_SETTINGS, maxWorkers: 1 });
  board.access.dispatch("p1", { type: "addCard", columnId: "todo", card: { id: "c2", title: "Two", description: "" } } as Op);
  await workers.start("p1", "c1");
  await expect(workers.start("p1", "c2")).rejects.toThrow("limit");
});

test("a resumed worker keeps its board tools", async () => {
  const { workers, runtime, calls } = setup();
  const s = await workers.start("p1", "c1");
  await settle();
  runtime.stop(s.id);
  const resumed = workers.resume(s, "Carry on");
  expect(resumed.id).toBe(s.id);
  expect(calls[1]!.options).toMatchObject({ resume: s.id });
  expect(await autoApproved(calls[1]!.options, BOARD_TOOL_NAMES)).toEqual(BOARD_TOOL_NAMES);
  expect(Object.keys(calls[1]!.options.mcpServers!)).toEqual(["kban"]);
});
