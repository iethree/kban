import { expect, test } from "bun:test";
import type { Card } from "@kban/shared/types";
import type { AgentStatus, SessionRecord } from "../src/ipc/contract";
import { agentStatus } from "../src/ipc/status";
import { attachedSession, localCardRuns } from "../src/renderer/card-session";

const card = (run?: Card["run"]): Card => ({
  id: "c1",
  number: 1,
  title: "Card",
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  run,
  createdAt: 0,
  updatedAt: 0,
});

const session = (id: string): SessionRecord => ({
  id,
  projectId: "p1",
  cardId: "c1",
  role: "worker",
  cwd: "/repo",
  title: "Card",
  state: "running",
  costUsd: 0,
  error: null,
  forkedFrom: null,
  model: null,
  effort: null,
  provider: "claude",
  externalId: null,
  createdAt: 0,
  updatedAt: 0,
});

const run = (sessionId: string): NonNullable<Card["run"]> => ({ state: "running", sessionId, machine: "", person: "", updatedAt: 0 });

test("a card with an agent attached opens that agent's session", () => {
  expect(attachedSession(card(run("s2")), [session("s1"), session("s2")])).toBe("s2");
});

test("a card without an agent opens no session", () => {
  expect(attachedSession(card(), [session("s1")])).toBeNull();
  expect(attachedSession(undefined, [session("s1")])).toBeNull();
});

test("an agent running on another machine has no session here to open", () => {
  expect(attachedSession(card(run("elsewhere")), [session("s1")])).toBeNull();
});

const status = (live = true) => agentStatus({ record: session("s1"), live, approvals: [], question: null, seenAt: null });
const badge = (report: Card["run"], ...statuses: AgentStatus[]) => localCardRuns("p1", { c1: card(report) }, statuses).get("c1");

test("local work shows before the board reports it and through a long turn", () => {
  expect(badge(undefined, status())).toMatchObject({ live: true, run: { state: "running" } });
  const report = { ...run("s1"), state: "idle" as const, person: "Ryan", machine: "Mac" };
  expect(badge(report, status())).toEqual({ live: true, run: { ...report, state: "running" } });
});

test("a waiting, failed, or stopped session overrides its old running report", () => {
  for (const state of ["needs-you", "failed", "idle"] as const) {
    expect(badge(run("s1"), { ...status(), state })?.run.state).toBe(state);
  }
  // A stored running session without a process is idle in the sidebar too.
  expect(badge(run("s1"), status(false))).toMatchObject({ live: false, run: { state: "idle" } });
});

test("past sessions can't hide the active worker or override another machine's report", () => {
  const active = { ...status(), sessionId: "new" };
  expect(badge(run("s1"), active, status(false))?.run.sessionId).toBe("new");
  expect(badge(run("s1"), status(false), active)?.run.sessionId).toBe("new");
  expect(badge(run("elsewhere"), status(false))).toBeUndefined();
  expect(badge(undefined, status(false))).toBeUndefined();
});

test("only work on this card in this project counts", () => {
  expect(badge(run("s1"), { ...status(), projectId: "p2" }, { ...status(), cardId: "c2" }, { ...status(), cardId: null })).toBeUndefined();
});
