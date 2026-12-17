import { expect, test } from "bun:test";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import type { SessionRecord } from "../src/main/agents/store";
import { projectOverview, type OverviewInput } from "../src/main/overview";
import { agentStatus, type AgentStatus } from "../src/ipc/status";
import type { Approval } from "../src/main/agents/runtime";

const project = { id: "p1", origin: "https://kban.test", title: "Demo", repoPath: "/repo", hasKey: false, url: "" };
const DAY = Date.UTC(2026, 11, 6);

function doc(): Doc {
  let d = applyOp(emptyDoc(), { type: "init", title: "Demo", description: "", columns: [{ id: "todo", name: "Todo" }, { id: "done", name: "Done" }] }, 0);
  for (const id of ["c1", "c2", "c3"]) d = applyOp(d, { type: "addCard", columnId: "todo", card: { id, title: `Card ${id}`, description: "" } } as Op, 0);
  return d;
}
const run = (d: Doc, id: string, state: "running" | "needs-you" | "idle", sessionId: string, at = DAY + 1000) =>
  applyOp(d, { type: "setCardRun", id, run: { state, sessionId, machine: "other", person: "alex" } } as Op, at);

const session = (s: Partial<SessionRecord>): SessionRecord => ({
  id: "s1",
  projectId: "p1",
  cardId: null,
  role: "worker",
  cwd: "/repo",
  title: "Chat",
  state: "running",
  costUsd: 0,
  error: null,
  forkedFrom: null,
  model: null,
  effort: null,
  provider: "claude",
  externalId: null,
  createdAt: DAY,
  updatedAt: DAY,
  ...s,
});

/** A local session's status: live unless it's idle, unseen unless `seen`. */
const status = (s: Partial<SessionRecord>, more: { approvals?: string[]; seen?: boolean } = {}): AgentStatus =>
  agentStatus({
    record: session(s),
    live: (s.state ?? "running") !== "idle",
    approvals: (more.approvals ?? []).map((id) => ({ id, sessionId: s.id ?? "s1", toolName: "Bash", input: {}, summary: "Bash: ls" }) as Approval),
    question: null,
    seenAt: more.seen ? Number.MAX_SAFE_INTEGER : null,
  });

const input = (patch: Partial<OverviewInput>): OverviewInput => ({
  project,
  doc: doc(),
  boardStatus: "open",
  supervisor: "stopped",
  statuses: [],
  spentToday: 0,
  startOfDay: DAY,
  ...patch,
});

test("a project with nothing going on is idle", () => {
  expect(projectOverview(input({})).column).toBe("idle");
});

test("running agents on any machine, or a playing supervisor, make it running", () => {
  expect(projectOverview(input({ doc: run(doc(), "c1", "running", "x") }))).toMatchObject({ column: "running", running: 1 });
  expect(projectOverview(input({ supervisor: "running" })).column).toBe("running");
  // A local chat session counts too, and a card's badge for the same session isn't counted twice.
  const local = session({ id: "s1", cardId: "c1" });
  expect(projectOverview(input({ doc: run(doc(), "c1", "running", "s1"), statuses: [status(local)] })).running).toBe(1);
  // A card's badge from this Mac that its session has since left behind doesn't count.
  expect(projectOverview(input({ doc: run(doc(), "c1", "running", "s1"), statuses: [status({ ...local, state: "idle" })] })).running).toBe(0);
});

test("anything waiting for the user wins", () => {
  const o = projectOverview(input({ doc: run(run(doc(), "c1", "running", "x"), "c2", "needs-you", "y"), supervisor: "running" }));
  expect(o).toMatchObject({ column: "needs-you", running: 1, waiting: 1 });
  expect(o.needsYou[0]).toMatchObject({ cardId: "c2", label: "#2 Card c2", sessionId: "y" });

  const asking = session({ id: "s2", cardId: "c3" });
  const withApproval = projectOverview(input({ statuses: [status(asking, { approvals: ["a1"] })] }));
  expect(withApproval.needsYou[0]).toMatchObject({ label: "#3 Card c3", state: "needs-you" });
});

test("cards agents finished today put it in done today", () => {
  let d = run(doc(), "c1", "idle", "x");
  d = applyOp(d, { type: "moveCard", id: "c1", columnId: "done", index: 0 }, DAY + 2000);
  expect(projectOverview(input({ doc: d }))).toMatchObject({ column: "done-today", doneToday: 1 });
  // Yesterday's don't count.
  expect(projectOverview(input({ doc: d, startOfDay: DAY + 86_400_000 })).column).toBe("idle");
  // Offline: from this Mac's sessions.
  expect(projectOverview(input({ doc: null, statuses: [status({ state: "idle", updatedAt: DAY + 5 })] })).doneToday).toBe(1);
});

test("a failure the user hasn't looked at needs them; once seen, the project is idle again", () => {
  const failed = session({ id: "s3", cardId: "c3", state: "failed", error: "boom" });
  // Its card's badge still says running from before it failed.
  const d = run(doc(), "c3", "running", "s3");
  const o = projectOverview(input({ doc: d, statuses: [status(failed)] }));
  expect(o).toMatchObject({ column: "needs-you", failed: 1, running: 0, waiting: 0 });
  expect(o.needsYou).toEqual([{ sessionId: "s3", cardId: "c3", label: "#3 Card c3", state: "failed" }]);
  expect(projectOverview(input({ doc: d, statuses: [status(failed, { seen: true })] }))).toMatchObject({ column: "idle", failed: 0, running: 0 });
});
