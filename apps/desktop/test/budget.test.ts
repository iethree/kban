import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { migrate } from "../src/main/db";
import { AgentRuntime, BudgetError, MAX_TURNS, SPEND_POLL_MS, type QueryFn, type RuntimeEvent } from "../src/main/agents/runtime";
import { SessionStore, startOfDay } from "../src/main/agents/store";
import { DEFAULT_PROJECT_SETTINGS, SettingsStore } from "../src/main/settings";
import { DIRECTOR_PROJECT_ID, type ProjectSettings } from "../src/ipc/contract";

/** A queue the fake Claude Code's output is read from; the test decides what each turn says. */
function channel<T>() {
  const items: T[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(item: T) {
      items.push(item);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (items.length) yield items.shift()!;
        else if (ended) return;
        else await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    },
  };
}

interface Call {
  options: Options;
  prompts: string[];
  interrupted: number;
  closed: boolean;
  /** What /usage says the query has spent; null: it can't say. */
  usage: number | null;
  usageReads: number;
  out: ReturnType<typeof channel<SDKMessage>>;
}

/** Claude Code under the test's control: it records the prompts it reads and says what the test pushes. */
function manualQuery() {
  const calls: Call[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const out = channel<SDKMessage>();
    const call: Call = { options: options!, prompts: [], interrupted: 0, closed: false, usage: null, usageReads: 0, out };
    calls.push(call);
    void (async () => {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) call.prompts.push(m.message.content as string);
    })();
    const gen = (async function* () {
      yield* out;
    })() as unknown as Query;
    Object.assign(gen, {
      interrupt: async () => void call.interrupted++,
      close: () => {
        call.closed = true;
        out.end();
      },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        call.usageReads++;
        await new Promise((r) => setTimeout(r, 1));
        return call.usage === null ? null : { session: { total_cost_usd: call.usage } };
      },
    });
    return gen;
  };
  return { query, calls };
}

const result = (call: Call, total: number, extra: Record<string, unknown> = {}) =>
  call.out.push({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: total, num_turns: 1, ...extra } as unknown as SDKMessage);
const assistant = (call: Call) => call.out.push({ type: "assistant", message: { content: [] }, parent_tool_use_id: null } as unknown as SDKMessage);
const settle = () => new Promise((r) => setTimeout(r, 5));

function setup(initial: Partial<ProjectSettings> = {}) {
  const db = new Database(":memory:");
  migrate(db);
  let clock = new Date(2026, 11, 6, 12).getTime();
  const now = () => clock;
  const store = new SessionStore(db, now);
  const fake = manualQuery();
  const current: Record<string, ProjectSettings> = {};
  const settingsFor = (projectId: string) => (current[projectId] ??= { ...DEFAULT_PROJECT_SETTINGS, ...initial });
  let n = 0;
  const runtime = new AgentRuntime({
    query: fake.query,
    store,
    claudeExecutable: () => "/usr/local/bin/claude",
    clientApp: "kban-desktop/test",
    settings: settingsFor,
    now,
    newId: () => `s${++n}`,
  });
  const events: RuntimeEvent[] = [];
  runtime.on((e) => events.push(e));
  const budgets = () => events.flatMap((e) => (e.type === "budget" ? [e] : []));
  return { db, runtime, store, events, budgets, settingsFor, now, tick: (ms: number) => (clock += ms), ...fake };
}

test("spend is recorded per turn, so today counts only today's turns", async () => {
  const { runtime, store, calls, tick } = setup();
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "one", settings: DEFAULT_PROJECT_SETTINGS });
  await settle();
  result(calls[0]!, 3);
  await settle();
  expect(store.get(s.id)!.costUsd).toBeCloseTo(3);

  // The next day the same long-lived session spends another dollar: only that counts for the new day.
  tick(24 * 3600_000);
  runtime.send(s.id, "two");
  await settle();
  result(calls[0]!, 4);
  await settle();
  expect(store.get(s.id)!.costUsd).toBeCloseTo(4);
  expect(runtime.spentToday("p1")).toBeCloseTo(1);
  expect(store.spentSince("p1", 0)).toBeCloseTo(4);
});

test("upgrading keeps earlier sessions' totals, on the day each started", () => {
  const db = new Database(":memory:");
  migrate(db, 7);
  db.prepare(
    "INSERT INTO sessions (id, project_id, role, cwd, state, cost_usd, created_at, updated_at) VALUES ('old', 'p1', 'supervisor', '/r', 'idle', 9, 1000, ?)",
  ).run(Date.now());
  migrate(db);
  const store = new SessionStore(db);
  expect(store.spentSince("p1", 0)).toBe(9);
  // An old supervisor touched today doesn't count its whole history against today.
  expect(store.spentSince("p1", startOfDay(Date.now()))).toBe(0);
});

test("sessions get a turn limit by role, and a spending cap from whichever limit is nearer", async () => {
  const { runtime, store, calls } = setup();
  const prior = store.create({ id: "x", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "", state: "idle", forkedFrom: null });
  store.addSpend(prior.id, 8);

  runtime.start({ projectId: "p1", cwd: "/r", settings: { ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 10, sessionBudgetUsd: 5 } });
  expect(calls[0]!.options).toMatchObject({ maxTurns: MAX_TURNS.worker, maxBudgetUsd: 2 });
  runtime.start({ projectId: "p2", role: "supervisor", cwd: "/r", settings: { ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 10, sessionBudgetUsd: 5 } });
  expect(calls[1]!.options).toMatchObject({ maxTurns: MAX_TURNS.supervisor, maxBudgetUsd: 5 });
  runtime.start({ projectId: DIRECTOR_PROJECT_ID, role: "director", cwd: "/r", settings: DEFAULT_PROJECT_SETTINGS });
  expect(calls[2]!.options.maxTurns).toBe(MAX_TURNS.director);
  expect(calls[2]!.options.maxBudgetUsd).toBeUndefined();
});

test("send refuses at the daily limit, and a raised limit lets it through", async () => {
  const { runtime, store, calls, settingsFor, budgets } = setup({ dailyBudgetUsd: 1 });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "one", settings: settingsFor("p1") });
  await settle();
  result(calls[0]!, 0.4);
  await settle();
  // Another session's spending counts toward the same day.
  const other = store.create({ id: "o", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "", state: "idle", forkedFrom: null });
  store.addSpend(other.id, 0.6);

  expect(() => runtime.send(s.id, "two")).toThrow(BudgetError);
  expect(() => runtime.send(s.id, "two")).toThrow("spent its $1 for today");
  expect(calls[0]!.prompts).toEqual(["one"]);
  expect(budgets()[0]).toMatchObject({ projectId: "p1" });

  settingsFor("p1").dailyBudgetUsd = 5;
  runtime.send(s.id, "two");
  await settle();
  expect(calls[0]!.prompts).toEqual(["one", "two"]);
});

test("a turn that reaches the daily limit waits for the user, holds queued messages, and stops the project's other turns", async () => {
  const { runtime, store, calls, settingsFor, budgets } = setup({ dailyBudgetUsd: 1 });
  const a = runtime.start({ projectId: "p1", cwd: "/r", prompt: "a", settings: settingsFor("p1") });
  const b = runtime.start({ projectId: "p1", cwd: "/r", prompt: "b", settings: settingsFor("p1") });
  const elsewhere = runtime.start({ projectId: "p2", cwd: "/r", prompt: "c", settings: settingsFor("p2") });
  await settle();
  // Sent mid-turn: it waits for the turn's result rather than going straight to Claude Code.
  runtime.send(a.id, "a again");
  await settle();
  expect(calls[0]!.prompts).toEqual(["a"]);

  result(calls[0]!, 1.2);
  await settle();
  expect(store.get(a.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("spent its $1 for today") });
  // The queued message didn't start a turn past the limit.
  expect(calls[0]!.prompts).toEqual(["a"]);
  // b was working on the same project: interrupted, and it ends waiting for the user too.
  expect(calls[1]!.interrupted).toBe(1);
  expect(calls[2]!.interrupted).toBe(0);
  result(calls[1]!, 0.05, { subtype: "error_during_execution", is_error: true, errors: [] });
  await settle();
  expect(store.get(b.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("for today") });
  expect(store.get(elsewhere.id)!.state).toBe("running");
  expect(budgets()).toHaveLength(1);

  // Raised: the next message gets through, after the one that was waiting.
  settingsFor("p1").dailyBudgetUsd = 10;
  runtime.send(a.id, "carry on");
  await settle();
  expect(calls[0]!.prompts).toEqual(["a", "a again"]);
  expect(store.get(a.id)!.state).toBe("running");
});

test("spending mid-turn is read from Claude Code, so a long turn stops near the limit", async () => {
  const { runtime, store, calls, settingsFor, tick, budgets } = setup({ dailyBudgetUsd: 2 });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "big job", settings: settingsFor("p1") });
  await settle();
  const call = calls[0]!;

  call.usage = 0.5;
  assistant(call);
  await settle();
  // Not read again until SPEND_POLL_MS has passed.
  expect(call.usageReads).toBe(0);
  tick(SPEND_POLL_MS);
  assistant(call);
  await settle();
  expect(call.usageReads).toBe(1);
  expect(store.get(s.id)!.costUsd).toBeCloseTo(0.5);
  expect(call.interrupted).toBe(0);

  call.usage = 2.1;
  tick(SPEND_POLL_MS);
  assistant(call);
  await settle();
  expect(runtime.spentToday("p1")).toBeCloseTo(2.1);
  expect(call.interrupted).toBe(1);
  expect(budgets()).toHaveLength(1);

  // The interrupted turn's result counts only what wasn't counted yet.
  result(call, 2.2, { subtype: "error_during_execution", is_error: true, errors: [] });
  await settle();
  expect(store.get(s.id)).toMatchObject({ state: "needs-you", costUsd: expect.closeTo(2.2) });
  expect(runtime.spentToday("p1")).toBeCloseTo(2.2);
});

test("a session's own limit stops it without pausing the project, unless it's the supervisor", async () => {
  const { runtime, store, calls, settingsFor, budgets } = setup({ sessionBudgetUsd: 1 });
  const w = runtime.start({ projectId: "p1", cwd: "/r", prompt: "w", settings: settingsFor("p1") });
  await settle();
  result(calls[0]!, 1);
  await settle();
  expect(store.get(w.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("$1 limit") });
  expect(budgets()).toHaveLength(0);
  expect(() => runtime.send(w.id, "more")).toThrow("$1 limit");

  const sup = runtime.start({ projectId: "p1", role: "supervisor", cwd: "/r", prompt: "s", settings: settingsFor("p1") });
  await settle();
  result(calls[1]!, 1.5);
  await settle();
  expect(store.get(sup.id)!.state).toBe("needs-you");
  expect(budgets()).toEqual([{ type: "budget", projectId: "p1", reason: expect.stringContaining("$1 limit") }]);
});

test("Claude Code's own cap ends the query, waiting for the user; the next start gets the room left", async () => {
  const { runtime, store, calls, settingsFor } = setup({ dailyBudgetUsd: 3 });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "go", settings: settingsFor("p1") });
  await settle();
  expect(calls[0]!.options.maxBudgetUsd).toBe(3);
  result(calls[0]!, 2, { subtype: "error_max_budget_usd", is_error: true, errors: [] });
  await settle();
  expect(runtime.isLive(s.id)).toBe(false);
  expect(calls[0]!.closed).toBe(true);
  expect(store.get(s.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("$3 daily limit") });

  runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, prompt: "more", settings: settingsFor("p1") });
  expect(calls[1]!.options.maxBudgetUsd).toBe(1);
});

test("a turn that runs out of steps waits for the user", async () => {
  const { runtime, store, calls } = setup();
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "go", settings: DEFAULT_PROJECT_SETTINGS });
  await settle();
  result(calls[0]!, 0.3, { subtype: "error_max_turns", is_error: true, num_turns: 300, errors: [] });
  await settle();
  expect(store.get(s.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("300 steps") });
  expect(runtime.isLive(s.id)).toBe(true);
});

test("a resumed session counts only what it spends beyond its transcript's saved total", async () => {
  const { runtime, store, calls } = setup();
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "one", settings: DEFAULT_PROJECT_SETTINGS });
  await settle();
  result(calls[0]!, 0.5);
  await settle();
  runtime.stop(s.id);

  runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, prompt: "two", settings: DEFAULT_PROJECT_SETTINGS });
  calls[1]!.usage = 0.5; // read before the first message goes
  await settle();
  expect(calls[1]!.prompts).toEqual(["two"]);
  result(calls[1]!, 0.7);
  await settle();
  expect(store.get(s.id)!.costUsd).toBeCloseTo(0.7);
  expect(runtime.spentToday("p1")).toBeCloseTo(0.7);
});

test("resumes and restarts over the limit are refused, and wait for the user", () => {
  const { runtime, store } = setup({ dailyBudgetUsd: 1 });
  const s = store.create({ id: "r", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "", state: "running", forkedFrom: null });
  store.addSpend(s.id, 1);
  expect(() => runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, prompt: "go", settings: { ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 1 } })).toThrow(
    BudgetError,
  );
  expect(runtime.resumeInterrupted(() => ({ ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 1 }))).toEqual([]);
  expect(store.get(s.id)).toMatchObject({ state: "needs-you", error: expect.stringContaining("for today") });
});

test("the Director's settings are stored, and its daily limit applies to its sessions", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const settings = new SettingsStore(db);
  expect(settings.project(DIRECTOR_PROJECT_ID)).toEqual(DEFAULT_PROJECT_SETTINGS);
  settings.setProject(DIRECTOR_PROJECT_ID, { dailyBudgetUsd: 2, model: "claude-opus-5-5" });
  expect(settings.project(DIRECTOR_PROJECT_ID)).toMatchObject({ dailyBudgetUsd: 2, model: "claude-opus-5-5" });

  const { runtime, store } = setup();
  const d = store.create({ id: "d", projectId: DIRECTOR_PROJECT_ID, cardId: null, role: "director", cwd: "/r", title: "", state: "idle", forkedFrom: null });
  store.addSpend(d.id, 2);
  expect(() => runtime.start({ projectId: DIRECTOR_PROJECT_ID, role: "director", cwd: "/r", prompt: "hi", settings: settings.project(DIRECTOR_PROJECT_ID) })).toThrow(
    "The Director has spent its $2 for today",
  );
});
