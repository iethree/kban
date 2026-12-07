import { describe, expect, test } from "bun:test";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import type { Approval } from "../src/main/agents/runtime";
import type { SessionRecord } from "../src/main/agents/store";
import { INPUT_NEEDED_LABEL, attentionItems, inputNeededOps, spendLabel, staleInputNeededOps, staleRunOps } from "../src/main/attention";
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

describe("input-needed label", () => {
  const board = (labels?: string[], runSession: string | null = "s1"): Doc => {
    let doc: Doc = applyOp(emptyDoc(), { type: "init", title: "", description: "", columns: [{ id: "todo", name: "Todo" }] }, 0);
    doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id: "c1", title: "Fix login", description: "", ...(labels ? { labels } : {}) } } as Op, 0);
    if (runSession) doc = applyOp(doc, { type: "setCardRun", id: "c1", run: { state: "running", sessionId: runSession, machine: "mac", person: "ryan" } }, 0);
    return doc;
  };
  const status = (r: Partial<SessionRecord>, question: string | null = null, approvals: Approval[] = []) =>
    agentStatus({ record: session({ cardId: "c1", ...r }), live: true, approvals, question, seenAt: null });
  const apply = (doc: Doc, ops: Op[]) => ops.reduce((d, op) => applyOp(d, op, 1), doc);
  const approval = { id: "a1", sessionId: "s1", toolName: "Bash", input: {}, summary: "Bash: bun test" } as Approval;

  test("added when the worker asks the user a question, and coloured amber", () => {
    const doc = apply(board(["bug"]), inputNeededOps(board(["bug"]), status({ state: "needs-you" }, "Which database?"), status({ state: "running" })));
    expect(doc.cards.c1!.labels).toEqual(["bug", INPUT_NEEDED_LABEL]);
    expect(doc.labelColors?.[INPUT_NEEDED_LABEL]).toBe("#c98a12");
    // Asked again (e.g. a repeat status): nothing more to do.
    expect(inputNeededOps(doc, status({ state: "needs-you" }, "Which database?"), null)).toEqual([]);
  });

  test("a colour someone picked for the label is kept", () => {
    const doc = applyOp(board(), { type: "setLabelColor", name: INPUT_NEEDED_LABEL, color: "#e5484d" }, 0);
    expect(inputNeededOps(doc, status({ state: "needs-you" }, "Which database?"), null)).toEqual([
      { type: "updateCard", id: "c1", patch: { labels: [INPUT_NEEDED_LABEL] } },
    ]);
  });

  test("taken off once the question is answered, stopped or failed", () => {
    const asked = status({ state: "needs-you" }, "Which database?");
    for (const next of [status({ state: "running" }), status({ state: "idle" }), status({ state: "failed", error: "boom" })]) {
      const doc = apply(board(["bug", "Input-Needed"]), inputNeededOps(board(["bug", "Input-Needed"]), next, asked));
      expect(doc.cards.c1!.labels).toEqual(["bug"]);
    }
  });

  test("taken off when answered after a restart, when the question itself was lost", () => {
    const doc = board([INPUT_NEEDED_LABEL]);
    expect(inputNeededOps(doc, status({ state: "running" }), null)).toEqual([{ type: "updateCard", id: "c1", patch: { labels: [] } }]);
  });

  test("approvals and spending limits neither add nor take off the label", () => {
    expect(inputNeededOps(board(), status({ state: "running" }, null, [approval]), status({ state: "running" }))).toEqual([]);
    expect(inputNeededOps(board(), status({ state: "needs-you", error: "Stopped at its spending limit." }), null)).toEqual([]);
    // A worker that asked, then (after a restart) waits without its question, keeps the label.
    expect(inputNeededOps(board([INPUT_NEEDED_LABEL]), status({ state: "needs-you" }), status({ state: "needs-you" }, "Which database?"))).toEqual([]);
  });

  test("a label added by hand stays while the worker just runs on", () => {
    expect(inputNeededOps(board([INPUT_NEEDED_LABEL]), status({ state: "idle" }), status({ state: "running" }))).toEqual([]);
  });

  test("statuses of sessions that aren't the card's current one, or have no card, change nothing", () => {
    expect(inputNeededOps(board([], "s2"), status({ state: "needs-you" }, "Which database?"), null)).toEqual([]);
    expect(inputNeededOps(board([INPUT_NEEDED_LABEL], "s2"), status({ state: "idle" }), null)).toEqual([]);
    expect(inputNeededOps(board(), status({ state: "needs-you", cardId: null }, "Which database?"), null)).toEqual([]);
    expect(inputNeededOps(board(), status({ state: "needs-you", cardId: "gone" }, "Which database?"), null)).toEqual([]);
  });

  test("not added to a card that has as many labels as it can hold", () => {
    const full = Array.from({ length: 20 }, (_, i) => `l${i}`);
    expect(inputNeededOps(board(full), status({ state: "needs-you" }, "Which database?"), null)).toEqual([]);
  });

  test("stale labels from this Mac come off when their session no longer waits", () => {
    let doc: Doc = applyOp(emptyDoc(), { type: "init", title: "", description: "", columns: [{ id: "todo", name: "Todo" }] }, 0);
    for (const id of ["c1", "c2", "c3", "c4", "c5"]) {
      doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id, title: id, description: "", labels: [INPUT_NEEDED_LABEL] } } as Op, 0);
    }
    const run = (id: string, sessionId: string, machine = "mac") =>
      (doc = applyOp(doc, { type: "setCardRun", id, run: { state: "needs-you", sessionId, machine, person: "ryan" } }, 0));
    run("c1", "gone");
    run("c2", "finished");
    run("c3", "waiting");
    run("c4", "elsewhere", "other-mac");
    // c5 has no run: a label added by hand.
    const store: Record<string, SessionRecord> = {
      finished: session({ id: "finished", state: "idle" }),
      waiting: session({ id: "waiting", state: "needs-you" }),
    };
    expect(staleInputNeededOps(doc, "mac", (id) => store[id] ?? null, () => false)).toEqual([
      { type: "updateCard", id: "c1", patch: { labels: [] } },
      { type: "updateCard", id: "c2", patch: { labels: [] } },
    ]);
  });
});
