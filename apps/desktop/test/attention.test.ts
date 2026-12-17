import { expect, test } from "bun:test";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import type { Approval } from "../src/main/agents/runtime";
import type { SessionRecord } from "../src/main/agents/store";
import { attentionItems, leftoverInputNeededOps, spendLabel, staleRunOps } from "../src/main/attention";
import { agentStatus } from "../src/ipc/status";

const session = (s: Partial<SessionRecord>): SessionRecord => ({
  id: "s1",
  projectId: "p1",
  cardId: null,
  role: "worker",
  cwd: "/repo",
  title: "#1 Fix login",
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
  ...s,
});

test("approvals and questions each count once per session; failures don't", () => {
  const approval = { id: "a1", sessionId: "s1", toolName: "Bash", input: {}, summary: "Bash: bun test" } as Approval;
  const status = (r: Partial<SessionRecord>, approvals: Approval[] = [], question: string | null = null) =>
    agentStatus({ record: session(r), live: true, approvals, question, seenAt: null });
  const items = attentionItems([
    status({ id: "s1" }, [approval, { ...approval, id: "a2" }]),
    status({ id: "s2", state: "needs-you", title: "Two" }),
    status({ id: "s5", state: "needs-you", title: "Five" }, [], "Which database?"),
    status({ id: "s3", state: "failed", error: "boom" }),
    status({ id: "s4", state: "idle" }),
  ]);
  expect(items.map((i) => [i.sessionId, i.reason])).toEqual([
    ["s1", "wants to use Bash: bun test"],
    ["s2", "is waiting for you"],
    ["s5", "asks: Which database?"],
  ]);
});

test("stale run badges from this Mac are put right; other machines' are left alone", () => {
  let doc: Doc = applyOp(emptyDoc(), { type: "init", title: "", description: "", columns: [{ id: "todo", name: "Todo" }] }, 0);
  for (const id of ["c1", "c2", "c3", "c4", "c5"]) doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id, title: id, description: "" } } as Op, 0);
  const run = (id: string, state: "running" | "needs-you", sessionId: string, machine = "mac") =>
    (doc = applyOp(doc, { type: "setCardRun", id, run: { state, sessionId, machine, person: "ryan" } }, 0));
  run("c1", "running", "gone");
  run("c2", "running", "crashed");
  run("c3", "running", "live");
  run("c4", "needs-you", "finished");
  run("c5", "running", "elsewhere", "other-mac");

  const store: Record<string, SessionRecord> = {
    crashed: session({ id: "crashed", state: "running" }),
    live: session({ id: "live", state: "running" }),
    finished: session({ id: "finished", state: "idle" }),
  };
  const ops = staleRunOps(doc, "mac", (id) => store[id] ?? null, (id) => id === "live");
  expect(ops).toEqual([
    { type: "setCardRun", id: "c1", run: null },
    { type: "setCardRun", id: "c2", run: { state: "idle", sessionId: "crashed", machine: "mac", person: "ryan" } },
    { type: "setCardRun", id: "c4", run: { state: "idle", sessionId: "finished", machine: "mac", person: "ryan" } },
  ]);
});

test("spend label", () => {
  expect(spendLabel(1.234, null)).toBe("$1.23 today");
  expect(spendLabel(0.5, 5)).toBe("$0.50 of $5 today");
  expect(spendLabel(0.5, 2.5)).toBe("$0.50 of $2.50 today");
});

test("input-needed labels left by earlier versions come off this Mac's cards", () => {
  let doc: Doc = applyOp(emptyDoc(), { type: "init", title: "", description: "", columns: [{ id: "todo", name: "Todo" }] }, 0);
  const add = (id: string, labels: string[], machine: string | null = "mac") => {
    doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id, title: id, description: "", labels } } as Op, 0);
    if (machine) doc = applyOp(doc, { type: "setCardRun", id, run: { state: "idle", sessionId: id, machine, person: "ryan" } }, 0);
  };
  add("c1", ["bug", "input-needed"]);
  add("c2", ["Input-Needed"]);
  add("c3", ["bug"]);
  add("c4", ["input-needed"], "other-mac");
  // c5 has no run: a label added by hand.
  add("c5", ["input-needed"], null);
  expect(leftoverInputNeededOps(doc, "mac")).toEqual([
    { type: "updateCard", id: "c1", patch: { labels: ["bug"] } },
    { type: "updateCard", id: "c2", patch: { labels: [] } },
  ]);
});
