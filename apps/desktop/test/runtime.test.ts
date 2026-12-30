import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { migrate } from "../src/main/db";
import { AgentRuntime, RuntimeError, sdkPermissionMode, sessionPermissions, summarizeTool, type QueryFn, type RuntimeEvent } from "../src/main/agents/runtime";
import { SessionStore } from "../src/main/agents/store";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";
import { preToolUse } from "./auto-approve";
import { NO_CHOICE, type ModelChoice, type Providers } from "../src/ipc/models";
import type { CodexQueryParams } from "../src/main/agents/codex";

/**
 * Plays Claude Code: for each user message it optionally asks to use a tool (through canUseTool),
 * then reports a result costing $0.10 more than the last.
 */
type Script = { askTool?: string; askInput?: Record<string, unknown>; suggestions?: unknown[]; failAuth?: boolean; usage?: unknown; rateLimit?: unknown };

function fakeQuery(script: Script = {}) {
  const calls: {
    options: Options;
    prompts: string[];
    closed: boolean;
    interrupted: number;
    modes: string[];
    switches: unknown[];
    usageReads: number;
    decisions: unknown[];
  }[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const call = {
      options: options!,
      prompts: [] as string[],
      closed: false,
      interrupted: 0,
      modes: [] as string[],
      switches: [] as unknown[],
      usageReads: 0,
      decisions: [] as unknown[],
    };
    calls.push(call);
    let cost = 0;
    async function* run(): AsyncGenerator<SDKMessage, void> {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
        if (call.closed) return;
        call.prompts.push(msg.message.content as string);
        if (script.askTool) {
          const decision = await options!.canUseTool!(
            script.askTool,
            script.askInput ?? { command: "rm -rf build" },
            { signal: new AbortController().signal, toolUseID: "t1", suggestions: script.suggestions } as never,
          );
          call.decisions.push(decision);
          if (decision?.behavior === "allow") {
            await options!.hooks!.PostToolUse![0]!.hooks[0]!(
              { hook_event_name: "PostToolUse", tool_name: script.askTool, tool_input: { command: "rm -rf build" }, tool_use_id: "t1", tool_response: "", session_id: "x", transcript_path: "", cwd: "/" } as never,
              "t1",
              { signal: new AbortController().signal },
            );
          }
        }
        if (script.failAuth) {
          yield { type: "assistant", error: "authentication_failed", message: { content: [] } } as unknown as SDKMessage;
          yield { type: "result", subtype: "success", is_error: true, result: "Invalid API key", total_cost_usd: 0 } as unknown as SDKMessage;
          continue;
        }
        cost += 0.1;
        if (script.rateLimit) yield { type: "rate_limit_event", rate_limit_info: script.rateLimit } as unknown as SDKMessage;
        yield { type: "result", subtype: "success", total_cost_usd: cost, session_id: options!.sessionId ?? options!.resume } as unknown as SDKMessage;
      }
    }
    const gen = run() as unknown as Query;
    Object.assign(gen, {
      interrupt: async () => void call.interrupted++,
      setPermissionMode: async (mode: string) => void call.modes.push(mode),
      setModel: async (model?: string) => void call.switches.push({ model }),
      applyFlagSettings: async (flags: unknown) => void call.switches.push(flags),
      close: () => {
        call.closed = true;
      },
      ...(script.usage !== undefined && {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          call.usageReads++;
          return script.usage;
        },
      }),
    });
    return gen;
  };
  return { query, calls };
}

function setup(script: Script = {}, claude: string | null = "/usr/local/bin/claude", defaults: ModelChoice = NO_CHOICE, now?: () => number) {
  const db = new Database(":memory:");
  migrate(db);
  const store = new SessionStore(db);
  const fake = fakeQuery(script);
  let n = 0;
  const runtime = new AgentRuntime({
    query: fake.query,
    store,
    claudeExecutable: () => claude,
    clientApp: "kban-desktop/test",
    defaults: () => defaults,
    ...(now && { now }),
    newId: () => `00000000-0000-4000-8000-00000000000${++n}`,
  });
  const events: RuntimeEvent[] = [];
  runtime.on((e) => events.push(e));
  return { runtime, store, events, ...fake };
}

const settings = DEFAULT_PROJECT_SETTINGS;
const settle = () => new Promise((r) => setTimeout(r, 5));
const states = (events: RuntimeEvent[]) => events.flatMap((e) => (e.type === "state" ? [e.session.state] : []));

test("maps the app's permission modes to the SDK's", () => {
  expect(sdkPermissionMode("auto")).toEqual({ permissionMode: "auto" });
  expect(sdkPermissionMode("ask")).toEqual({ permissionMode: "default" });
  expect(sdkPermissionMode("acceptEdits")).toEqual({ permissionMode: "acceptEdits" });
  expect(sdkPermissionMode("fullAuto")).toEqual({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
});

test("starts a session with the local Claude Code, runs a turn and records its cost", async () => {
  const { runtime, store, events, calls } = setup();
  const s = runtime.start({ projectId: "p1", cardId: "c1", cwd: "/repo", prompt: "Fix the bug", settings });
  await settle();

  const opts = calls[0]!.options;
  expect(opts.sessionId).toBe(s.id);
  expect(opts.cwd).toBe("/repo");
  expect(opts.permissionMode).toBe("auto");
  expect(opts.includePartialMessages).toBe(true);
  expect(opts.forwardSubagentText).toBe(true);
  // Claude Code on this Mac, with its own sign-in: the app adds no credentials.
  expect(opts.pathToClaudeCodeExecutable).toBe("/usr/local/bin/claude");
  expect(opts.env!.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("kban-desktop/test");
  expect(opts.maxBudgetUsd).toBeUndefined();
  expect(calls[0]!.prompts).toEqual(["Fix the bug"]);
  expect(states(events)).toEqual(["running", "idle"]);
  expect(store.get(s.id)).toMatchObject({ projectId: "p1", cardId: "c1", state: "idle", costUsd: 0.1 });

  // Streaming input: more messages go to the same query.
  runtime.send(s.id, "Also add a test");
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.prompts).toEqual(["Fix the bug", "Also add a test"]);
  expect(store.get(s.id)!.costUsd).toBeCloseTo(0.2);
});

test("refuses to start without Claude Code or over the daily limit", () => {
  expect(() => setup({}, null).runtime.start({ projectId: "p1", cwd: "/r", settings })).toThrow("isn't installed");

  const { runtime, store } = setup();
  const s = store.create({ id: "old", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "", state: "idle", forkedFrom: null });
  store.addSpend(s.id, 5);
  expect(() => runtime.start({ projectId: "p1", cwd: "/r", settings: { ...settings, dailyBudgetUsd: 5 } })).toThrow("spent its $5 for today");
  expect(() => runtime.start({ projectId: "p2", cwd: "/r", settings: { ...settings, dailyBudgetUsd: 5 } })).not.toThrow();
});

test("asks for approval, waits as needs-you, and logs the tool call", async () => {
  const { runtime, store, events } = setup({ askTool: "Bash" });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings: { ...settings, permissionMode: "ask" } });
  await settle();
  expect(store.get(s.id)!.state).toBe("needs-you");
  const approval = runtime.pendingApprovals()[0]!;
  expect(approval).toMatchObject({ sessionId: s.id, toolName: "Bash", summary: "Bash: rm -rf build" });

  expect(runtime.respond(approval.id, true)).toBe(true);
  await settle();
  expect(runtime.pendingApprovals()).toEqual([]);
  expect(states(events)).toEqual(["running", "needs-you", "running", "idle"]);
  expect(store.toolCalls(s.id)).toMatchObject([{ tool: "Bash", summary: "Bash: rm -rf build", ok: true }]);
  expect(runtime.respond(approval.id, true)).toBe(false);
});

const QUESTIONS = {
  questions: [
    { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "Postgres", description: "Hosted" }, { label: "SQLite", description: "A file", preview: "db.sqlite" }] },
    { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "Search", description: "" }, { label: "Export", description: "" }] },
  ],
};

test("AskUserQuestion comes up as questions to answer, and the answers go back keyed by question text", async () => {
  // Claude Code offers no rules for it, but even if it did, a question can't be always allowed.
  const { runtime, store, calls } = setup({ askTool: "AskUserQuestion", askInput: QUESTIONS, suggestions: [{ type: "addRules", rules: [{ toolName: "AskUserQuestion" }], behavior: "allow", destination: "session" }] });
  // In every permission mode: auto mode asks the user too.
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "plan it", settings });
  await settle();
  expect(store.get(s.id)!.state).toBe("needs-you");
  const approval = runtime.pendingApprovals()[0]!;
  expect(approval).toMatchObject({ toolName: "AskUserQuestion", summary: "Which database?\nWhich features?", canAlwaysAllow: false });
  expect(approval.questions).toEqual([
    { question: "Which database?", header: "Database", multiSelect: false, other: true, secret: false, options: [{ label: "Postgres", description: "Hosted" }, { label: "SQLite", description: "A file", preview: "db.sqlite" }] },
    { question: "Which features?", header: "Features", multiSelect: true, other: true, secret: false, options: [{ label: "Search", description: "" }, { label: "Export", description: "" }] },
  ]);

  // The bug: allowing it without answers made the tool say "The user did not answer the questions."
  expect(runtime.respond(approval.id, true)).toBe(false);
  expect(runtime.pendingApprovals()).toHaveLength(1);

  const answers = { answers: { "Which database?": "SQLite", "Which features?": "Search, Export" }, annotations: { "Which database?": { preview: "db.sqlite" } } };
  expect(runtime.answer(approval.id, answers)).toBe(true);
  await settle();
  expect(calls[0]!.decisions).toEqual([{ behavior: "allow", updatedInput: { ...QUESTIONS, ...answers } }]);
  expect(runtime.pendingApprovals()).toEqual([]);
  expect(store.get(s.id)!.state).toBe("idle");
  expect(runtime.answer(approval.id, answers)).toBe(false);
});

test("skipping an agent's questions denies the tool call; answer() refuses an ordinary approval", async () => {
  const { runtime, calls } = setup({ askTool: "AskUserQuestion", askInput: QUESTIONS });
  runtime.start({ projectId: "p1", cwd: "/r", prompt: "plan it", settings });
  await settle();
  expect(runtime.respond(runtime.pendingApprovals()[0]!.id, false, "Skipped")).toBe(true);
  await settle();
  expect(calls[0]!.decisions).toEqual([{ behavior: "deny", message: "Skipped" }]);

  const bash = setup({ askTool: "Bash" });
  bash.runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings });
  await settle();
  const plain = bash.runtime.pendingApprovals()[0]!;
  expect(plain.questions).toBeUndefined();
  expect(bash.runtime.answer(plain.id, { answers: {} })).toBe(false);
});

test("an approval says when it was asked, and whether it can be always allowed", async () => {
  const { runtime } = setup({ askTool: "Bash" }, undefined, undefined, () => 42);
  runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings: { ...settings, permissionMode: "ask" } });
  await settle();
  // No suggestions from Claude Code: nothing to always allow.
  expect(runtime.pendingApprovals()[0]).toMatchObject({ createdAt: 42, canAlwaysAllow: false });
});

test("always allow passes Claude Code's suggested rules back, kept to the session", async () => {
  const suggestions = [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm -rf build" }], behavior: "allow", destination: "localSettings" },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
  ];
  const { runtime, calls } = setup({ askTool: "Bash", suggestions });
  runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings: { ...settings, permissionMode: "ask" } });
  await settle();
  const approval = runtime.pendingApprovals()[0]!;
  expect(approval.canAlwaysAllow).toBe(true);
  expect(runtime.respond(approval.id, true, undefined, true)).toBe(true);
  await settle();
  expect(calls[0]!.decisions).toEqual([
    {
      behavior: "allow",
      updatedInput: { command: "rm -rf build" },
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm -rf build" }], behavior: "allow", destination: "session" }],
    },
  ]);
});

test("a plain allow doesn't add rules, even when Claude Code suggested some", async () => {
  const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }];
  const { runtime, calls } = setup({ askTool: "Bash", suggestions });
  runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings: { ...settings, permissionMode: "ask" } });
  await settle();
  runtime.respond(runtime.pendingApprovals()[0]!.id, true);
  await settle();
  expect(calls[0]!.decisions).toEqual([{ behavior: "allow", updatedInput: { command: "rm -rf build" } }]);
});

test("session permissions keep only allow rules and directories, for this session", () => {
  expect(sessionPermissions(undefined)).toEqual([]);
  expect(
    sessionPermissions([
      { type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "userSettings" },
      { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "deny", destination: "session" },
      { type: "addDirectories", directories: ["/tmp"], destination: "projectSettings" },
      { type: "setMode", mode: "bypassPermissions", destination: "session" },
      { type: "removeRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" },
    ]),
  ).toEqual([
    { type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" },
    { type: "addDirectories", directories: ["/tmp"], destination: "session" },
  ]);
});

test("a denied tool call is not logged as run", async () => {
  const { runtime, store } = setup({ askTool: "Bash" });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "clean", settings });
  await settle();
  runtime.respond(runtime.pendingApprovals()[0]!.id, false, "Not that");
  await settle();
  expect(store.toolCalls(s.id)).toEqual([]);
  expect(store.get(s.id)!.state).toBe("idle");
});

test("interrupt denies pending approvals and interrupts the query", async () => {
  const { runtime, calls } = setup({ askTool: "Bash" });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "go", settings });
  await settle();
  await runtime.interrupt(s.id);
  expect(calls[0]!.interrupted).toBe(1);
  expect(runtime.pendingApprovals()).toEqual([]);
});

test("resume continues the same session; fork starts a copy; the session budget carries over", async () => {
  const { runtime, store, calls } = setup();
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "one", settings, title: "Bug" });
  await settle();
  runtime.stop(s.id);
  expect(runtime.isLive(s.id)).toBe(false);

  runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, prompt: "two", settings: { ...settings, sessionBudgetUsd: 1 } });
  await settle();
  expect(calls[1]!.options).toMatchObject({ resume: s.id, maxBudgetUsd: 0.9 });
  expect(calls[1]!.options.sessionId).toBeUndefined();
  // Costs add up across queries on one session.
  expect(store.get(s.id)!.costUsd).toBeCloseTo(0.2);

  const fork = runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, fork: true, settings });
  expect(fork.id).not.toBe(s.id);
  expect(calls[2]!.options).toMatchObject({ resume: s.id, forkSession: true, sessionId: fork.id });
  expect(store.get(fork.id)).toMatchObject({ forkedFrom: s.id, title: "Bug (fork)", costUsd: 0 });

  expect(() => runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, settings })).toThrow("already running");
  runtime.stop(s.id);
  store.addSpend(s.id, 0.8);
  expect(() => runtime.start({ projectId: "p1", cwd: "/r", resume: s.id, settings: { ...settings, sessionBudgetUsd: 1 } })).toThrow("limit");
});

test("after a restart, sessions that were working are resumed", async () => {
  const { runtime, store, calls } = setup();
  store.create({ id: "a", projectId: "p1", cardId: "c1", role: "worker", cwd: "/r", title: "", state: "running", forkedFrom: null });
  store.create({ id: "b", projectId: "gone", cardId: null, role: "worker", cwd: "/r", title: "", state: "needs-you", forkedFrom: null });
  store.create({ id: "c", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "", state: "idle", forkedFrom: null });

  const resumed = runtime.resumeInterrupted((id) => (id === "p1" ? settings : null));
  expect(resumed.map((s) => s.id)).toEqual(["a"]);
  expect(calls[0]!.options.resume).toBe("a");
  expect(store.get("b")!.state).toBe("idle");
  await settle();
  expect(calls[0]!.prompts[0]).toContain("restarted");
});

test("model and effort come from the session, else the project, else the app", async () => {
  const { runtime, store, calls } = setup({}, "/usr/local/bin/claude", { model: "claude-opus-5-5", effort: "high" });
  // Nothing picked by the project or the session: the app's defaults.
  const a = runtime.start({ projectId: "p1", cwd: "/r", settings });
  expect(calls[0]!.options).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
  expect(store.get(a.id)).toMatchObject({ model: null, effort: null });

  // The project picks a model; effort still comes from the app.
  runtime.start({ projectId: "p1", cwd: "/r", settings: { ...settings, model: "claude-sonnet-5-5" } });
  expect(calls[1]!.options).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });

  // The session picks both, and keeps them when resumed or forked.
  const b = runtime.start({ projectId: "p1", cwd: "/r", settings: { ...settings, model: "claude-sonnet-5-5" }, model: "claude-haiku-5-5", effort: "low" });
  expect(calls[2]!.options).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
  runtime.stop(b.id);
  runtime.start({ projectId: "p1", cwd: "/r", resume: b.id, settings });
  expect(calls[3]!.options).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
  const fork = runtime.start({ projectId: "p1", cwd: "/r", resume: b.id, fork: true, settings, effort: null });
  expect(store.get(fork.id)).toMatchObject({ model: "claude-haiku-5-5", effort: null });
  expect(calls[4]!.options).toMatchObject({ model: "claude-haiku-5-5", effort: "high" });
});

test("without any pick, Claude Code chooses the model and effort", () => {
  const { runtime, calls } = setup();
  runtime.start({ projectId: "p1", cwd: "/r", settings });
  expect(calls[0]!.options.model).toBeUndefined();
  expect(calls[0]!.options.effort).toBeUndefined();
});

test("setModel stores the session's pick and switches a live session", async () => {
  const { runtime, store, calls, events } = setup({}, "/usr/local/bin/claude", { model: "claude-opus-5-5", effort: null });
  const s = runtime.start({ projectId: "p1", cwd: "/r", settings });
  expect(await runtime.setModel(s.id, { model: "claude-haiku-5-5" })).toMatchObject({ model: "claude-haiku-5-5", effort: null });
  expect(await runtime.setModel(s.id, { effort: "max" })).toMatchObject({ model: "claude-haiku-5-5", effort: "max" });
  // Back to the default: the live session switches to what it inherits.
  await runtime.setModel(s.id, { model: null });
  expect(calls[0]!.switches).toEqual([{ model: "claude-haiku-5-5" }, { effortLevel: "max" }, { model: "claude-opus-5-5" }]);
  expect(store.get(s.id)).toMatchObject({ model: null, effort: "max" });
  // The window hears about it.
  expect(events.filter((e) => e.type === "state").at(-1)).toMatchObject({ session: { effort: "max", model: null } });
  // A stopped session just stores it; unknown sessions are ignored.
  runtime.stop(s.id);
  await runtime.setModel(s.id, { effort: "bogus" as never });
  expect(store.get(s.id)!.effort).toBeNull();
  expect(await runtime.setModel("nope", { model: "x" })).toBeNull();
});

test("setPermissionMode changes a live session's mode", async () => {
  const { runtime, calls } = setup();
  const s = runtime.start({ projectId: "p1", cwd: "/r", settings });
  await runtime.setPermissionMode(s.id, "fullAuto");
  expect(calls[0]!.modes).toEqual(["bypassPermissions"]);
});

test("an API error fails the session with a readable reason", async () => {
  const { runtime, store } = setup({ failAuth: true });
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "hi", settings });
  await settle();
  expect(store.get(s.id)).toMatchObject({ state: "failed", error: expect.stringContaining("isn't signed in") });
});

const usage = {
  rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 42, resets_at: "2026-12-06T20:00:00Z" }, seven_day: { utilization: 12, resets_at: null } },
};

test("the plan's limits come from rate limit events, then Claude Code's usage data after a turn", async () => {
  let clock = 1_000_000;
  const { runtime, calls, events } = setup({ usage, rateLimit: { status: "allowed", rateLimitType: "seven_day", utilization: 0.1 } }, undefined, undefined, () => clock);
  const s = runtime.start({ projectId: "p1", cwd: "/r", prompt: "hi", settings });
  await settle();
  const plans = events.flatMap((e) => (e.type === "plan" ? [e.plan] : []));
  expect(plans[0]).toMatchObject({ weekly: { percent: 10 } });
  expect(plans.at(-1)).toMatchObject({ available: true, fiveHour: { percent: 42, resetsAt: Date.parse("2026-12-06T20:00:00Z") }, weekly: { percent: 12 } });
  expect(runtime.planUsage()).toEqual(plans.at(-1)!);
  expect(calls[0]!.usageReads).toBe(1);

  // Read at most once a minute.
  runtime.send(s.id, "again");
  await settle();
  expect(calls[0]!.usageReads).toBe(1);
  clock += 61_000;
  runtime.send(s.id, "and again");
  await settle();
  expect(calls[0]!.usageReads).toBe(2);
  expect(calls).toHaveLength(1);
});

test("with no session running, the plan's limits are read through a short-lived Claude Code", async () => {
  let clock = 1_000_000;
  const { runtime, calls } = setup({ usage }, undefined, undefined, () => clock);
  expect(runtime.planUsage()).toBeNull();
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.options).toMatchObject({ persistSession: false, settingSources: [], pathToClaudeCodeExecutable: "/usr/local/bin/claude" });
  expect(calls[0]!.prompts).toEqual([]);
  expect(calls[0]!.closed).toBe(true);
  expect(runtime.planUsage()).toMatchObject({ fiveHour: { percent: 42 } });
  // Fresh enough: not read again.
  await settle();
  expect(calls).toHaveLength(1);
  clock += 6 * 60_000;
  runtime.planUsage();
  await settle();
  expect(calls).toHaveLength(2);
});

test("an older Claude Code without usage data leaves the plan unknown", async () => {
  const { runtime, events } = setup();
  runtime.start({ projectId: "p1", cwd: "/r", prompt: "hi", settings });
  await settle();
  expect(events.some((e) => e.type === "plan")).toBe(false);
  expect(runtime.planUsage()).toBeNull();
});

test("summarizeTool", () => {
  expect(summarizeTool("Bash", { command: "ls\n  -la" })).toBe("Bash: ls -la");
  expect(summarizeTool("Edit", { file_path: "/a.ts" })).toBe("Edit: /a.ts");
  expect(summarizeTool("TodoWrite", {})).toBe("TodoWrite");
});

test("a worker can't push even in full auto, and isn't asked about it; other sessions aren't guarded", async () => {
  const { runtime, calls } = setup();
  const settings = { ...DEFAULT_PROJECT_SETTINGS, permissionMode: "fullAuto" as const };
  runtime.start({ projectId: "p1", cwd: "/repo", settings, role: "worker" });
  runtime.start({ projectId: "p1", cwd: "/repo", settings, role: "supervisor" });
  const [worker, supervisor] = calls.map((c) => c.options);
  expect(worker!.permissionMode).toBe("bypassPermissions");
  expect(await preToolUse(worker!, "Bash", { command: "git push --force" }, "/repo")).toMatchObject({ decision: "deny", reason: expect.stringContaining("Blocked by the kban app") });
  expect(await preToolUse(worker!, "Bash", { command: "git status" }, "/repo")).toBeNull();
  const asked = await worker!.canUseTool!("Bash", { command: "git push" }, { signal: new AbortController().signal, toolUseID: "t1" } as never);
  expect(asked).toMatchObject({ behavior: "deny", message: expect.stringContaining("can't push") });
  expect(runtime.pendingApprovals()).toEqual([]);
  expect(Object.values(worker!.env!)).toContain("url.kban-push-blocked::.pushInsteadOf");

  expect(await preToolUse(supervisor!, "Bash", { command: "git push" }, "/repo")).toBeNull();
  expect(Object.values(supervisor!.env!)).not.toContain("url.kban-push-blocked::.pushInsteadOf");
});

test("a worker runs without the app's secrets; other sessions keep its environment", () => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  process.env.GH_TOKEN = "ghp_test";
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  try {
    const { runtime, calls } = setup();
    runtime.start({ projectId: "p1", cwd: "/repo", settings: DEFAULT_PROJECT_SETTINGS, role: "worker" });
    runtime.start({ projectId: "p1", cwd: "/repo", settings: DEFAULT_PROJECT_SETTINGS, role: "supervisor" });
    const [worker, supervisor] = calls.map((c) => c.options.env!);
    expect(worker!.GH_TOKEN).toBeUndefined();
    expect(worker!.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(worker!.PATH).toBe(process.env.PATH);
    expect(supervisor!.GH_TOKEN).toBe("ghp_test");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

/** A runtime with Codex too: Codex sessions go to a second fake, which records what it was given. */
function setupCodex(
  providers: Providers = { claude: true, codex: true },
  defaults: ModelChoice = NO_CHOICE,
  codexPath: string | null = "/opt/homebrew/bin/codex",
  extra: { rateLimits?: (executable: string) => Promise<unknown>; now?: () => number } = {},
) {
  const db = new Database(":memory:");
  migrate(db);
  const store = new SessionStore(db);
  const claude = fakeQuery();
  const codex = fakeQuery();
  const codexCalls: CodexQueryParams[] = [];
  let n = 0;
  const runtime = new AgentRuntime({
    query: claude.query,
    store,
    claudeExecutable: () => "/usr/local/bin/claude",
    codex: {
      executable: () => codexPath,
      query: (params) => (codexCalls.push(params), codex.query({ prompt: params.prompt, options: params.options })),
      ...(extra.rateLimits ? { rateLimits: extra.rateLimits } : {}),
    },
    providers: () => providers,
    clientApp: "kban-desktop/test",
    defaults: () => defaults,
    newId: () => `00000000-0000-4000-8000-00000000000${++n}`,
    ...(extra.now ? { now: extra.now } : {}),
  });
  const events: RuntimeEvent[] = [];
  runtime.on((e) => events.push(e));
  return { runtime, store, claude: claude.calls, codex: codex.calls, codexCalls, events };
}

test("a session on a Codex model runs on Codex, and keeps Codex's thread id", async () => {
  const { runtime, store, claude, codex, codexCalls } = setupCodex();
  const s = runtime.start({ projectId: "p1", cwd: "/repo", prompt: "Hi", settings, model: "codex:gpt-6" });
  await settle();
  expect(claude).toHaveLength(0);
  expect(codex[0]!.prompts).toEqual(["Hi"]);
  expect(codexCalls[0]).toMatchObject({ sessionId: s.id, executable: "/opt/homebrew/bin/codex", thread: { resume: null, fork: false } });
  expect(codexCalls[0]!.options.model).toBe("codex:gpt-6");
  const env = codexCalls[0]!.options.env!;
  expect(env.KBAN_AGENT || env.KANBAN_AGENT).toBe(process.env.KBAN_AGENT || process.env.KANBAN_AGENT || "codex");
  expect(store.get(s.id)).toMatchObject({ provider: "codex", externalId: null });
  codexCalls[0]!.thread.onThread("th-1");
  expect(store.get(s.id)!.externalId).toBe("th-1");

  // Resuming continues Codex's thread; a fork copies it through the turn of the message picked.
  runtime.stop(s.id);
  runtime.start({ projectId: "p1", cwd: "/repo", settings, resume: s.id });
  expect(codexCalls[1]!.thread).toMatchObject({ resume: "th-1", fork: false });
  const f = runtime.start({ projectId: "p1", cwd: "/repo", settings, resume: s.id, fork: true, resumeAt: "turn-2/item-9" });
  expect(codexCalls[2]!.thread).toMatchObject({ resume: "th-1", fork: true, forkAtTurn: "turn-2" });
  expect(store.get(f.id)!.provider).toBe("codex");
});

test("a new session's CLI follows the project's or app's model, else Claude Code", () => {
  const project = { ...settings, model: "codex:gpt-6" };
  expect(setupCodex().runtime.start({ projectId: "p1", cwd: "/r", settings: project }).provider).toBe("codex");
  expect(setupCodex(undefined, { model: "codex:gpt-6", effort: null }).runtime.start({ projectId: "p1", cwd: "/r", settings }).provider).toBe("codex");
  expect(setupCodex().runtime.start({ projectId: "p1", cwd: "/r", settings }).provider).toBe("claude");
  // The session's own pick wins.
  expect(setupCodex().runtime.start({ projectId: "p1", cwd: "/r", settings: project, model: "claude-opus-5-5" }).provider).toBe("claude");
  // With Codex off, a project on a Codex model gets Claude Code; with only Codex on, everything runs there.
  expect(setupCodex({ claude: true, codex: false }).runtime.start({ projectId: "p1", cwd: "/r", settings: project }).provider).toBe("claude");
  expect(setupCodex({ claude: false, codex: true }).runtime.start({ projectId: "p1", cwd: "/r", settings }).provider).toBe("codex");
});

test("a CLI that's off or missing refuses its sessions", () => {
  expect(() => setupCodex({ claude: true, codex: false }).runtime.start({ projectId: "p1", cwd: "/r", settings, model: "codex:gpt-6" })).toThrow("Codex is turned off");
  expect(() => setupCodex({ claude: false, codex: true }).runtime.start({ projectId: "p1", cwd: "/r", settings, model: "claude-opus-5-5" })).toThrow("Claude Code is turned off");
  expect(() => setupCodex(undefined, NO_CHOICE, null).runtime.start({ projectId: "p1", cwd: "/r", settings, model: "codex:gpt-6" })).toThrow("Codex isn't installed");

  // A session keeps its CLI: resuming it needs that CLI on, and a fork can't switch.
  const providers = { claude: true, codex: true };
  const { runtime } = setupCodex(providers);
  const s = runtime.start({ projectId: "p1", cwd: "/r", settings, model: "codex:gpt-6" });
  runtime.stop(s.id);
  expect(() => runtime.start({ projectId: "p1", cwd: "/r", settings, resume: s.id, fork: true, model: "claude-opus-5-5" })).toThrow("can only use Codex's models");
  providers.codex = false;
  expect(() => runtime.start({ projectId: "p1", cwd: "/r", settings, resume: s.id })).toThrow("Codex is turned off");
});

test("a Codex session only takes Codex models, from its own pick or the levels above", async () => {
  const { runtime, store, codex } = setupCodex(undefined, { model: "claude-opus-5-5", effort: "high" });
  const s = runtime.start({ projectId: "p1", cwd: "/r", settings: { ...settings, model: "codex:gpt-6" } });
  // The project's Codex model; the app's effort.
  expect(codex[0]!.options).toMatchObject({ model: "codex:gpt-6", effort: "high" });
  // A Claude model above a Codex session is skipped: Codex picks its own.
  const t = runtime.start({ projectId: "p1", cwd: "/r", settings, model: null });
  expect(store.get(t.id)!.provider).toBe("claude");

  await runtime.setModel(s.id, { model: "claude-sonnet-5-5", effort: "low" });
  expect(store.get(s.id)).toMatchObject({ model: null, effort: "low" });
  await runtime.setModel(s.id, { model: "codex:gpt-6-mini" });
  expect(store.get(s.id)!.model).toBe("codex:gpt-6-mini");
  expect(codex[0]!.switches).toContainEqual({ model: "codex:gpt-6-mini" });
});

const codexLimits = { rateLimits: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 8, windowDurationMins: 10_080, resetsAt: null } } };

test("Codex's plan limits are read on their own, through a short-lived Codex, and not more than once a minute", async () => {
  let clock = 1_000_000;
  const reads: string[] = [];
  const { runtime, claude, events } = setupCodex(undefined, undefined, undefined, {
    rateLimits: async (path) => (reads.push(path), codexLimits),
    now: () => clock,
  });
  expect(runtime.codexPlanUsage()).toBeNull();
  await settle();
  expect(reads).toEqual(["/opt/homebrew/bin/codex"]);
  const plan = { available: true, fiveHour: { percent: 30, resetsAt: 1_800_000_000_000 }, weekly: { percent: 8, resetsAt: null }, updatedAt: clock };
  expect(runtime.codexPlanUsage()).toEqual(plan);
  expect(events.filter((e) => e.type === "codexPlan")).toEqual([{ type: "codexPlan", plan }]);
  // Claude's plan is a separate read, through Claude Code.
  expect(events.some((e) => e.type === "plan")).toBe(false);
  expect(claude).toHaveLength(0);
  await settle();
  expect(reads).toHaveLength(1);
  clock += 6 * 60_000;
  runtime.codexPlanUsage();
  await settle();
  expect(reads).toHaveLength(2);
});

test("Codex's plan reads as unavailable when it isn't signed in with a plan; a failed read keeps what was known", async () => {
  let answer: () => Promise<unknown> = async () => null;
  let clock = 1_000_000;
  const { runtime } = setupCodex(undefined, undefined, undefined, { rateLimits: () => answer(), now: () => clock });
  runtime.codexPlanUsage();
  await settle();
  expect(runtime.codexPlanUsage()).toMatchObject({ available: false, fiveHour: null, weekly: null });

  answer = async () => codexLimits;
  clock += 6 * 60_000;
  runtime.codexPlanUsage();
  await settle();
  expect(runtime.codexPlanUsage()).toMatchObject({ available: true, fiveHour: { percent: 30 } });

  answer = async () => {
    throw new Error("offline");
  };
  clock += 6 * 60_000;
  const warn = console.warn;
  console.warn = () => {};
  try {
    runtime.codexPlanUsage();
    await settle();
  } finally {
    console.warn = warn;
  }
  expect(runtime.codexPlanUsage()).toMatchObject({ available: true, fiveHour: { percent: 30 } });
});

test("with Codex turned off or not installed there's no Codex plan, and none is read", async () => {
  for (const [providers, path] of [
    [{ claude: true, codex: false }, "/opt/homebrew/bin/codex"],
    [{ claude: true, codex: true }, null],
  ] as const) {
    const reads: string[] = [];
    const { runtime } = setupCodex(providers, undefined, path, { rateLimits: async (p) => (reads.push(p), codexLimits) });
    expect(runtime.codexPlanUsage()).toBeNull();
    await settle();
    expect(reads).toEqual([]);
  }
});

test("a Codex session's rate limit updates change Codex's plan, not Claude's", async () => {
  const { runtime, codexCalls, events } = setupCodex();
  runtime.start({ projectId: "p1", cwd: "/repo", prompt: "Hi", settings, model: "codex:gpt-6" });
  await settle();
  codexCalls[0]!.onRateLimits!({ rateLimits: { limitId: "codex", primary: { usedPercent: 64, windowDurationMins: 10_080, resetsAt: null } } });
  expect(runtime.codexPlanUsage()).toMatchObject({ available: true, fiveHour: null, weekly: { percent: 64 } });
  expect(events.filter((e) => e.type === "codexPlan")).toHaveLength(1);
  expect(events.some((e) => e.type === "plan")).toBe(false);
});
