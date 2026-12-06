import { expect, test } from "bun:test";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import { LIMITS, type Doc, type Op } from "@kban/shared/types";
import { projectBytes, projectFullError, refuseGrowth, sizeDelta, utf8Bytes } from "../src/project-size";

const init: Op = { type: "init", title: "T", description: "", color: "#000000", columns: [{ id: "c1", name: "Todo" }] };
const card = (id: string, description = ""): Op => ({
  type: "addCard",
  columnId: "c1",
  card: { id, title: `Card ${id}`, description, priority: "none", size: "none", assignee: "" },
});

const run = (ops: Op[], doc: Doc = emptyDoc()) => ops.reduce((d, op) => applyOp(d, op, 1_000), doc);

/** Applies each op, checking the running total against a full measurement after every step. */
function track(ops: Op[], doc: Doc = emptyDoc()) {
  let bytes = projectBytes(doc);
  for (const op of ops) {
    const next = applyOp(doc, op, 1_000);
    bytes += sizeDelta(doc, next);
    expect(bytes).toBe(projectBytes(next));
    doc = next;
  }
  return { doc, bytes };
}

test("counts UTF-8 bytes", () => {
  for (const s of ["", "abc", "é", "€uro", "日本語", "😀 ok", "a\u0000b"]) {
    expect(utf8Bytes(s)).toBe(new TextEncoder().encode(s).length);
  }
});

test("measures the project row, every card and every document", () => {
  const doc = run([init, card("k1", "x".repeat(1000)), { type: "addDocument", document: { id: "d1", title: "Notes", body: "y".repeat(500) } }]);
  const { cards, documents, ...project } = doc;
  const expected = [project, ...Object.values(cards), ...Object.values(documents)].reduce(
    (n: number, row) => n + utf8Bytes(JSON.stringify(row)),
    0,
  );
  expect(projectBytes(doc)).toBe(expected);
  expect(projectBytes(doc)).toBeGreaterThan(1500);
});

test("keeps a running total that matches a full measurement through every kind of edit", () => {
  track([
    init,
    card("k1", "hello"),
    card("k2", "日本語 ".repeat(50)),
    { type: "updateCard", id: "k1", patch: { description: "a much longer description ".repeat(20), labels: ["bug"] } },
    { type: "appendToCard", id: "k2", text: "more 😀" },
    { type: "moveCard", id: "k2", columnId: "c1", index: 0 },
    { type: "addColumn", id: "c2", name: "Done" },
    { type: "moveCard", id: "k1", columnId: "c2", index: 0 },
    { type: "setLabelColor", name: "bug", color: "red" },
    { type: "addDocument", document: { id: "d1", title: "Doc", body: "body" } },
    { type: "appendToDocument", id: "d1", text: " and more" },
    { type: "updateDocument", id: "d1", patch: { body: "" } },
    { type: "updateProject", title: "Renamed", description: "now with a description" },
    { type: "deleteCard", id: "k1" },
    { type: "deleteDocument", id: "d1" },
    { type: "deleteColumn", id: "c2" },
  ]);
});

test("refuses only growth past the limit", () => {
  const limit = 1000;
  expect(refuseGrowth(card("k"), 900, 999, limit)).toBe(false);
  expect(refuseGrowth(card("k"), 900, 1000, limit)).toBe(false);
  expect(refuseGrowth(card("k"), 900, 1001, limit)).toBe(true);
  // An import replacing the project is measured the same way.
  expect(refuseGrowth(null, 10, 1001, limit)).toBe(true);
});

test("a project already over the limit still accepts edits that don't make it bigger", () => {
  const limit = 1000;
  // Made before the limit existed.
  expect(refuseGrowth({ type: "deleteCard", id: "k" }, 5000, 4000, limit)).toBe(false);
  expect(refuseGrowth({ type: "moveCard", id: "k", columnId: "c", index: 0 }, 5000, 5000, limit)).toBe(false);
  expect(refuseGrowth({ type: "updateCard", id: "k", patch: { title: "longer" } }, 5000, 5001, limit)).toBe(true);
});

test("lets the app's own small status updates through on a full project", () => {
  const limit = 1000;
  const run: Op = { type: "setCardRun", id: "k", run: { state: "running", sessionId: "s", machine: "m", person: "p" } };
  expect(refuseGrowth(run, 1000, 1200, limit)).toBe(false);
  expect(refuseGrowth({ type: "guessColumnIcon", id: "c", name: "Todo", icon: "todo" }, 1000, 1050, limit)).toBe(false);
});

test("at the default limit, a full project refuses another big card but can still be cut down", () => {
  const big = "z".repeat(LIMITS.description);
  let { doc, bytes } = track([init]);
  const perCard = sizeDelta(doc, applyOp(doc, card("k0", big), 1_000));
  // Fill to just under the limit (one card's size includes its id in the column, so allow a little).
  const count = Math.floor((LIMITS.projectBytes - bytes) / (perCard + 10));
  doc = run(Array.from({ length: count }, (_, i) => card(`k${i}`, big)), doc);
  bytes = projectBytes(doc);
  expect(bytes).toBeLessThanOrEqual(LIMITS.projectBytes);
  expect(bytes).toBeGreaterThan(LIMITS.projectBytes - 2 * perCard);

  const add = (op: Op) => refuseGrowth(op, bytes, bytes + sizeDelta(doc, applyOp(doc, op, 1_000)));
  // Within two more big cards the limit is reached, and the card that crosses it is refused.
  const once = applyOp(doc, card("more", big), 1_000);
  const crossing = projectBytes(once) > LIMITS.projectBytes ? doc : once;
  const crossingBytes = projectBytes(crossing);
  const over = card("over", big);
  const after = crossingBytes + sizeDelta(crossing, applyOp(crossing, over, 1_000));
  expect(after).toBeGreaterThan(LIMITS.projectBytes);
  expect(refuseGrowth(over, crossingBytes, after)).toBe(true);
  expect(add({ type: "deleteCard", id: "k0" })).toBe(false);
  expect(add({ type: "updateCard", id: "k1", patch: { description: "" } })).toBe(false);
});

test("explains the refusal and how to make room", () => {
  const message = projectFullError(8.4 * 1024 * 1024);
  expect(message).toContain("8.4 MB");
  expect(message).toContain("at most 8 MB");
  expect(message).toContain("Delete cards or documents");
});
