import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { migrate } from "../src/main/db";
import { AgentRuntime, type Approval, type QueryFn } from "../src/main/agents/runtime";
import { AgentStatuses } from "../src/main/agents/status";
import { SessionStore, type SessionRecord } from "../src/main/agents/store";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";
import { agentStatus, needsYouReason, statusNotice, type AgentStatus } from "../src/ipc/status";

/**
 * Plays Claude Code. Each message is a script: "tool" asks to use Bash first, "ask" asks the user a
 * question (as request_human does), "fail" ends the turn on an error; anything else just finishes.
 */
function setup() {
  const db = new Database(":memory:");
  migrate(db);
  let clock = 1_000;
  const now = () => ++clock;
  const sessions = new SessionStore(db, now);
  let runtime!: AgentRuntime;
  const query: QueryFn = ({ prompt, options }) => {
    async function* run(): AsyncGenerator<SDKMessage, void> {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
        const text = msg.message.content as string;
        if (text === "tool") await options!.canUseTool!("Bash", { command: "bun test" }, { signal: new AbortController().signal, toolUseID: "t1" } as never);
        if (text === "ask") runtime.holdForUser(options!.sessionId!, "Which database?");
        if (text === "fail") yield { type: "result", subtype: "error_during_execution", errors: ["It broke."], total_cost_usd: 0 } as unknown as SDKMessage;
        else yield { type: "result", subtype: "success", total_cost_usd: 0, session_id: options!.sessionId } as unknown as SDKMessage;
      }
    }
    const gen = run() as unknown as Query;
    Object.assign(gen, { interrupt: async () => {}, close: () => {}, setPermissionMode: async () => {} });
    return gen;
  };
  runtime = new AgentRuntime({ query, store: sessions, claudeExecutable: () => "/usr/local/bin/claude", clientApp: "test", now });
  const statuses = new AgentStatuses({ runtime, sessions });
  const heard: { next: AgentStatus; prev: AgentStatus | null }[] = [];
  statuses.on((next, prev) => heard.push({ next, prev }));
  const start = (prompt: string, role: "worker" | "chat" | "supervisor" = "worker") =>
    runtime.start({ projectId: "p1", cardId: role === "worker" ? "c1" : null, role, cwd: "/repo", prompt, settings: { ...DEFAULT_PROJECT_SETTINGS, permissionMode: "ask" } });
  return { runtime, sessions, statuses, heard, start };
}

const settle = () => new Promise((r) => setTimeout(r, 5));
const states = (heard: { next: AgentStatus }[]) => heard.map((h) => h.next.state);

test("a turn runs, then finishes idle and unseen until the user opens the session", async () => {
  const { statuses, heard, start } = setup();
  const s = start("go");
  await settle();
  expect(states(heard)).toEqual(["running", "idle"]);
  expect(heard[0]!.next).toMatchObject({ live: true, unseen: false, needs: null });
  expect(statuses.get(s.id)).toMatchObject({ state: "idle", unseen: true, live: true });

  expect(statuses.markSeen(s.id)).toMatchObject({ state: "idle", unseen: false });
  expect(heard.at(-1)!.next.unseen).toBe(false);
  // Opening it again changes nothing, so nothing is broadcast.
  const count = heard.length;
  statuses.markSeen(s.id);
  expect(heard).toHaveLength(count);
});

test("an approval makes it need you, with the approval attached; answering it runs it again", async () => {
  const { runtime, statuses, heard, start } = setup();
  const s = start("tool");
  await settle();
  const waiting = statuses.get(s.id)!;
  expect(waiting.state).toBe("needs-you");
  expect(waiting.needs!.approvals).toMatchObject([{ toolName: "Bash", summary: "Bash: bun test" }]);
  expect(needsYouReason(waiting)).toBe("wants to use Bash: bun test");
  // The state change and the approval are heard as one change.
  expect(states(heard)).toEqual(["running", "needs-you"]);

  runtime.respond(waiting.needs!.approvals[0]!.id, true);
  await settle();
  // No step in between where it needs you with nothing to answer.
  expect(states(heard)).toEqual(["running", "needs-you", "running", "idle"]);
  expect(heard.every((h) => h.next.state !== "needs-you" || h.next.needs!.approvals.length)).toBe(true);
});

test("a question makes it need you when the turn ends, with the question attached until the user answers", async () => {
  const { runtime, statuses, start } = setup();
  const s = start("ask");
  await settle();
  const waiting = statuses.get(s.id)!;
  expect(waiting).toMatchObject({ state: "needs-you", needs: { approvals: [], question: "Which database?", reason: null } });
  // When it asked, so the chat can queue the question with approvals, oldest first.
  expect(waiting.needs!.askedAt).toBeGreaterThan(1_000);
  expect(needsYouReason(waiting)).toBe("asks: Which database?");

  runtime.send(s.id, "Postgres");
  expect(statuses.get(s.id)).toMatchObject({ state: "running", needs: null });
  await settle();
  expect(statuses.get(s.id)).toMatchObject({ state: "idle", needs: null });
  expect(runtime.question(s.id)).toBeNull();
});

test("a failure is failed and unseen, with its error; a message runs it again", async () => {
  const { runtime, statuses, start } = setup();
  const s = start("fail");
  await settle();
  expect(statuses.get(s.id)).toMatchObject({ state: "failed", unseen: true, error: "It broke.", needs: null });

  statuses.markSeen(s.id);
  expect(statuses.get(s.id)).toMatchObject({ state: "failed", unseen: false });
  runtime.send(s.id, "try again");
  expect(statuses.get(s.id)).toMatchObject({ state: "running", error: null });
  await settle();
  // Changed again since the user looked.
  expect(statuses.get(s.id)).toMatchObject({ state: "idle", unseen: true });
});

test("stopping a session that needs the user makes it idle, and drops its question", async () => {
  const { runtime, statuses, start } = setup();
  const s = start("ask");
  await settle();
  runtime.stop(s.id);
  await settle();
  expect(statuses.get(s.id)).toMatchObject({ state: "idle", live: false, needs: null });
  expect(runtime.question(s.id)).toBeNull();
});

test("supervisor sessions are never unseen", async () => {
  const { statuses, start } = setup();
  const s = start("go", "supervisor");
  await settle();
  expect(statuses.get(s.id)).toMatchObject({ state: "idle", unseen: false });
});

test("lists statuses by project, and by stored state", async () => {
  const { sessions, statuses, start } = setup();
  start("tool");
  await settle();
  sessions.create({ id: "other", projectId: "p2", cardId: null, role: "chat", cwd: "/r", title: "Other", state: "idle", forkedFrom: null });
  expect(statuses.list({ projectId: "p2" }).map((s) => s.sessionId)).toEqual(["other"]);
  expect(statuses.list({ states: ["running", "needs-you"] }).map((s) => s.state)).toEqual(["needs-you"]);
  expect(statuses.list()).toHaveLength(2);
});

const record = (r: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "s1",
  projectId: "p1",
  cardId: null,
  role: "worker",
  cwd: "/repo",
  title: "#1 Fix login",
  state: "idle",
  costUsd: 0,
  error: null,
  forkedFrom: null,
  model: null,
  effort: null,
  provider: "claude",
  externalId: null,
  createdAt: 0,
  updatedAt: 100,
  ...r,
});
const status = (r: Partial<SessionRecord> = {}, more: { live?: boolean; approvals?: Approval[]; question?: string | null; seenAt?: number | null } = {}) =>
  agentStatus({ record: record(r), live: more.live ?? true, approvals: more.approvals ?? [], question: more.question ?? null, seenAt: more.seenAt === undefined ? 50 : more.seenAt });

test("a stored running session without a process is idle; a stopped one at a limit still needs you", () => {
  expect(status({ state: "running" }, { live: false }).state).toBe("idle");
  expect(status({ state: "needs-you", error: "Spent its $5 for today." }, { live: false })).toMatchObject({
    state: "needs-you",
    needs: { approvals: [], question: null, reason: "Spent its $5 for today." },
  });
  // Never opened: unseen once it settles. Seen after it last changed: not.
  expect(status({}, { seenAt: null }).unseen).toBe(true);
  expect(status({}, { seenAt: 100 }).unseen).toBe(false);
  expect(status({ state: "running" }, { seenAt: null }).unseen).toBe(false);
});

test("notices: a session that starts needing you or fails, once; each new approval", () => {
  const approval = { id: "a1", sessionId: "s1", toolName: "Bash", input: {}, summary: "Bash: bun test" } as Approval;
  const running = status({ state: "running" });
  const asking = status({ state: "needs-you" }, { question: "Which database?" });
  expect(statusNotice(running, asking)).toMatchObject({ kind: "needs-you", title: "#1 Fix login needs you", body: "Which database?" });
  expect(statusNotice(asking, { ...asking, unseen: false })).toBeNull();

  // An agent's questions (AskUserQuestion) read as a question, not a tool to allow.
  const question = { ...approval, id: "q1", toolName: "AskUserQuestion", summary: "Which database?", questions: [] } as Approval;
  const questioned = status({ state: "needs-you" }, { approvals: [question] });
  expect(statusNotice(running, questioned)).toMatchObject({ kind: "needs-you", title: "#1 Fix login asks you", body: "Which database?" });
  expect(needsYouReason(questioned)).toBe("asks: Which database?");

  const one = status({ state: "running" }, { approvals: [approval] });
  expect(statusNotice(running, one)).toMatchObject({ kind: "needs-you", title: "#1 Fix login needs approval", body: "Wants to use Bash: bun test" });
  expect(statusNotice(one, status({ state: "running" }, { approvals: [approval, { ...approval, id: "a2", summary: "Bash: rm x" }] }))).toMatchObject({ body: "Wants to use Bash: rm x" });

  const failed = status({ state: "failed", error: "It broke." });
  expect(statusNotice(running, failed)).toMatchObject({ kind: "failed", title: "#1 Fix login stopped", body: "It broke.", projectId: "p1", sessionId: "s1" });
  expect(statusNotice(null, failed)).not.toBeNull();
  expect(statusNotice(failed, { ...failed, unseen: false })).toBeNull();
  expect(statusNotice(running, status({ state: "idle" }))).toBeNull();
});

test("sessions from before the unseen state count as seen", () => {
  const db = new Database(":memory:");
  migrate(db, 8);
  db.prepare(
    "INSERT INTO sessions (id, project_id, role, cwd, title, state, created_at, updated_at) VALUES ('old', 'p1', 'worker', '/r', 'Old', 'idle', 1, 42)",
  ).run();
  migrate(db);
  const sessions = new SessionStore(db);
  expect(sessions.seenAt("old")).toBe(42);
  sessions.create({ id: "new", projectId: "p1", cardId: null, role: "worker", cwd: "/r", title: "New", state: "idle", forkedFrom: null });
  expect(sessions.seenTimes({ projectId: "p1" })).toEqual(new Map<string, number | null>([["old", 42], ["new", null]]));
});
