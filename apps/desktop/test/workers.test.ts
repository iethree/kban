import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { migrate } from "../src/main/db";
import { AgentRuntime, type QueryFn } from "../src/main/agents/runtime";
import { SessionStore } from "../src/main/agents/store";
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

function setup(toolCall?: Parameters<typeof fakeQuery>[0]) {
  const db = new Database(":memory:");
  migrate(db);
  const sessions = new SessionStore(db);
  const fake = fakeQuery(toolCall);
  const runtime = new AgentRuntime({ query: fake.query, store: sessions, apiKey: () => "sk-ant-x", clientApp: "test" });
  const b = board();
  const workers = new CardWorkers({
    runtime,
    sessions,
    board: b.access,
    project: (id) => (id === "p1" ? { id, origin: "https://kban.test", title: "Demo", repoPath: "/repo", hasKey: false, url: "" } : null),
    settings: () => DEFAULT_PROJECT_SETTINGS,
    agentName: "claude",
    person: "ryan",
    machine: "mac",
    mcpServer: (handlers) => {
      fake.capture(handlers);
      return { type: "sdk", name: "kban", instance: {} } as never;
    },
  });
  return { workers, runtime, sessions, board: b, ...fake };
}

test("starting claims the card, moves it to in progress and sends the card as the first message", async () => {
  const { workers, board, calls } = setup();
  const session = workers.start("p1", "c1");
  await settle();
  expect(board.doc.cards.c1!.assignee).toBe("claude");
  expect(board.doc.columns.find((c) => c.id === "doing")!.cardIds).toContain("c1");
  expect(session).toMatchObject({ cardId: "c1", cwd: "/repo", title: "#1 Fix login", role: "worker" });

  const opts = calls[0]!.options;
  expect(opts.allowedTools).toEqual(BOARD_TOOL_NAMES);
  expect(Object.keys(opts.mcpServers!)).toEqual(["kban"]);
  expect((opts.systemPrompt as { append: string }).append).toContain("exactly one git commit");
  expect((opts.systemPrompt as { append: string }).append).toContain("Don't push.");

  // A second start returns the running session instead of starting another.
  expect(workers.start("p1", "c1").id).toBe(session.id);
  expect(calls).toHaveLength(1);
});

test("the card's run badge follows the session", async () => {
  const { workers, board } = setup();
  const session = workers.start("p1", "c1");
  await settle();
  const runs = board.ops.filter((o) => o.type === "setCardRun");
  expect(runs.map((o) => (o as Extract<Op, { type: "setCardRun" }>).run?.state)).toEqual(["running", "idle"]);
  expect(board.doc.cards.c1!.run).toMatchObject({ state: "idle", sessionId: session.id, machine: "mac", person: "ryan" });
});

test("refuses when offline, or when someone else claimed the card (unless forced)", () => {
  const a = setup();
  a.board.setOnline(false);
  expect(() => a.workers.start("p1", "c1")).toThrow("offline");

  const b = setup();
  b.board.access.dispatch("p1", { type: "claimCard", id: "c1", assignee: "alex" });
  expect(() => b.workers.start("p1", "c1")).toThrow("claimed by alex");
  expect(b.workers.start("p1", "c1", { force: true }).cardId).toBe("c1");
  expect(() => b.workers.start("p1", "nope")).toThrow("isn't on the board");
});

test("card_done logs the summary and moves the card to done", async () => {
  const { workers, board } = setup({ name: "card_done", args: { summary: "Fixed in abc123" } });
  workers.start("p1", "c1");
  await settle();
  expect(board.doc.columns.find((c) => c.id === "done")!.cardIds).toContain("c1");
  expect(board.doc.cards.c1!.description).toMatch(/claude — done:\*\* Fixed in abc123/);
});

test("request_human puts the question on the card and leaves the session needing the user", async () => {
  const { workers, sessions, board } = setup({ name: "request_human", args: { question: "Which login flow?" } });
  const s = workers.start("p1", "c1");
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
