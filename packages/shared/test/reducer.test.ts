import { describe, expect, test } from "bun:test";
import { applyOp, emptyDoc, normalizeDoc, resolveCardRef } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { exportDoc, importDoc, sanitizeOp } from "@kban/shared/validate";

const run = (ops: Op[], doc: Doc = emptyDoc()) => ops.reduce((d, op, i) => applyOp(d, op, 1000 + i), doc);

const card = (id: string, title = id) => ({ id, title, description: "", priority: "none" as const, size: "m" as const, assignee: "" });

const base = run([
  { type: "init", title: "P", description: "", columns: [{ id: "a", name: "A" }, { id: "b", name: "B" }] },
  { type: "addCard", columnId: "a", card: card("c1") },
  { type: "addCard", columnId: "a", card: card("c2") },
  { type: "addCard", columnId: "a", card: card("c3") },
]);

const ids = (doc: Doc) => Object.fromEntries(doc.columns.map((c) => [c.id, c.cardIds]));

describe("applyOp", () => {
  test("init only applies once", () => {
    expect(base.initialized).toBe(true);
    const again = applyOp(base, { type: "init", title: "X", description: "", columns: [] }, 0);
    expect(again).toBe(base);
  });

  test("updateProject that changes nothing keeps the doc", () => {
    expect(applyOp(base, { type: "updateProject", title: "P" }, 0)).toBe(base);
    expect(applyOp(base, { type: "updateProject" } as Op, 0)).toBe(base);
    expect(applyOp(base, { type: "updateProject", title: "Q" }, 5).title).toBe("Q");
  });

  test("ops before init are ignored", () => {
    const doc = emptyDoc();
    expect(applyOp(doc, { type: "addColumn", id: "x", name: "X" }, 0)).toBe(doc);
  });

  test("reorders within a column", () => {
    expect(ids(run([{ type: "moveCard", id: "c1", columnId: "a", index: 2 }], base)).a).toEqual(["c2", "c3", "c1"]);
    expect(ids(run([{ type: "moveCard", id: "c3", columnId: "a", index: 0 }], base)).a).toEqual(["c3", "c1", "c2"]);
  });

  test("moves between columns", () => {
    const doc = run([{ type: "moveCard", id: "c2", columnId: "b", index: 0 }], base);
    expect(ids(doc)).toEqual({ a: ["c1", "c3"], b: ["c2"] });
  });

  test("moving to the current position is a no-op", () => {
    expect(applyOp(base, { type: "moveCard", id: "c2", columnId: "a", index: 1 }, 0)).toBe(base);
  });

  test("ops are idempotent so they can be safely resent", () => {
    const op: Op = { type: "addCard", columnId: "b", card: card("c4") };
    const once = run([op], base);
    expect(run([op], once)).toBe(once);
    const move: Op = { type: "moveCard", id: "c1", columnId: "b", index: 0 };
    expect(ids(run([move, move], base))).toEqual(ids(run([move], base)));
  });

  test("deleting a column deletes its cards", () => {
    const doc = run([{ type: "deleteColumn", id: "a" }], base);
    expect(doc.columns.map((c) => c.id)).toEqual(["b"]);
    expect(Object.keys(doc.cards)).toEqual([]);
  });

  test("unchanged cards keep their identity (used for incremental persistence)", () => {
    const doc = run([{ type: "updateCard", id: "c1", patch: { priority: "high" } }], base);
    expect(doc.cards.c1!.priority).toBe("high");
    expect(doc.cards.c2).toBe(base.cards.c2);
  });

  test("moveColumn", () => {
    const doc = run([{ type: "moveColumn", id: "b", index: 0 }], base);
    expect(doc.columns.map((c) => c.id)).toEqual(["b", "a"]);
  });
});

describe("sanitizeOp", () => {
  test("rejects garbage", () => {
    expect(sanitizeOp(null)).toBeNull();
    expect(sanitizeOp({ type: "nope" })).toBeNull();
    expect(sanitizeOp({ type: "updateCard", id: "c1", patch: { priority: "urgent" } })).toBeNull();
    expect(sanitizeOp({ type: "deleteCard", id: "../../etc" })).toBeNull();
  });

  test("fills card defaults and truncates long strings", () => {
    const op = sanitizeOp({ type: "addCard", columnId: "a", card: { id: "x", title: "t".repeat(1000) } });
    expect(op).toMatchObject({ type: "addCard", card: { priority: "none", size: "none", description: "" } });
    expect((op as Extract<Op, { type: "addCard" }>).card.title.length).toBe(200);
  });
});

describe("export / import", () => {
  test("round-trips", () => {
    const doc = run([{ type: "updateCard", id: "c2", patch: { size: "xl", description: "hi" } }], base);
    const back = importDoc(JSON.parse(JSON.stringify(exportDoc(doc))));
    expect(ids(back)).toEqual(ids(doc));
    expect(back.cards.c2).toMatchObject({ size: "xl", description: "hi" });
    expect(back.title).toBe("P");
  });

  test("accepts minimal hand-written files", () => {
    const doc = importDoc({ title: "Mine", columns: [{ name: "Todo", cards: [{ title: "One", priority: "high" }] }] });
    expect(doc.columns).toHaveLength(1);
    const [c] = Object.values(doc.cards);
    expect(c).toMatchObject({ title: "One", priority: "high", size: "none" });
  });

  test("rejects malformed files", () => {
    expect(() => importDoc([])).toThrow();
    expect(() => importDoc({ project: { columns: "nope" } })).toThrow();
  });
});

describe("documents", () => {
  const withDocs = run(
    [
      { type: "addDocument", document: { id: "d1", title: "Spec", body: "# Spec" } },
      { type: "addDocument", document: { id: "d2", title: "Notes", body: "" } },
    ],
    base,
  );

  test("add, update and delete", () => {
    expect(withDocs.documentIds).toEqual(["d1", "d2"]);
    const updated = run([{ type: "updateDocument", id: "d2", patch: { body: "- [ ] todo" } }], withDocs);
    expect(updated.documents.d2!.body).toBe("- [ ] todo");
    expect(updated.documents.d1).toBe(withDocs.documents.d1);
    const deleted = run([{ type: "deleteDocument", id: "d1" }], updated);
    expect(deleted.documentIds).toEqual(["d2"]);
    expect(deleted.documents.d1).toBeUndefined();
  });

  test("adding the same document twice is a no-op", () => {
    expect(run([{ type: "addDocument", document: { id: "d1", title: "X", body: "" } }], withDocs)).toBe(withDocs);
  });

  test("round-trip through export, and old exports without documents still import", () => {
    const back = importDoc(JSON.parse(JSON.stringify(exportDoc(withDocs))));
    expect(back.documentIds).toEqual(["d1", "d2"]);
    expect(back.documents.d1).toMatchObject({ title: "Spec", body: "# Spec" });
    expect(importDoc({ columns: [] }).documentIds).toEqual([]);
  });

  test("sanitizeOp validates document ops", () => {
    expect(sanitizeOp({ type: "addDocument", document: { id: "x" } })).toEqual({
      type: "addDocument",
      document: { id: "x", title: "", body: "" },
    });
    expect(sanitizeOp({ type: "updateDocument", id: "x", patch: { body: 5 } })).toBeNull();
  });
});

test("moveCard without an index moves to the bottom", () => {
  const op = sanitizeOp({ type: "moveCard", id: "c1", columnId: "a" })!;
  expect(ids(run([op], base)).a).toEqual(["c2", "c3", "c1"]);
});

describe("card numbers, claiming and appending", () => {
  test("cards are numbered in creation order and numbers aren't reused", () => {
    expect([base.cards.c1!.number, base.cards.c2!.number, base.cards.c3!.number]).toEqual([1, 2, 3]);
    const doc = run([{ type: "deleteCard", id: "c3" }, { type: "addCard", columnId: "b", card: card("c4") }], base);
    expect(doc.cards.c4!.number).toBe(4);
  });

  test("claimCard won't take a card from someone else unless forced", () => {
    const claimed = run([{ type: "claimCard", id: "c1", assignee: "claude" }], base);
    expect(claimed.cards.c1!.assignee).toBe("claude");
    expect(applyOp(claimed, { type: "claimCard", id: "c1", assignee: "codex" }, 0)).toBe(claimed);
    expect(applyOp(claimed, { type: "claimCard", id: "c1", assignee: "claude" }, 0)).toBe(claimed);
    expect(run([{ type: "claimCard", id: "c1", assignee: "codex", force: true }], claimed).cards.c1!.assignee).toBe("codex");
  });

  test("appendToCard adds a paragraph without touching existing text", () => {
    const once = run([{ type: "appendToCard", id: "c1", text: "first note" }], base);
    expect(once.cards.c1!.description).toBe("first note");
    const twice = run([{ type: "appendToCard", id: "c1", text: "  second note  " }], once);
    expect(twice.cards.c1!.description).toBe("first note\n\nsecond note");
    expect(applyOp(twice, { type: "appendToCard", id: "c1", text: "   " }, 0)).toBe(twice);
  });

  test("appendToDocument", () => {
    const doc = run(
      [
        { type: "addDocument", document: { id: "d1", title: "Log", body: "# Log" } },
        { type: "appendToDocument", id: "d1", text: "- entry" },
      ],
      base,
    );
    expect(doc.documents.d1!.body).toBe("# Log\n\n- entry");
  });

  test("normalizeDoc numbers cards from older projects in board order and keeps valid numbers", () => {
    const legacy = structuredClone(base) as any;
    delete legacy.nextCardNumber;
    for (const c of Object.values(legacy.cards) as any[]) {
      delete c.number;
      delete c.assignee;
    }
    legacy.cards.c2.number = 7;
    const fixed = normalizeDoc(legacy);
    expect(fixed.cards.c2!.number).toBe(7);
    expect([fixed.cards.c1!.number, fixed.cards.c3!.number]).toEqual([8, 9]);
    expect(fixed.nextCardNumber).toBe(10);
    expect(fixed.cards.c1!.assignee).toBe("");
    expect(normalizeDoc(fixed)).toBe(fixed);
  });

  test("import keeps card numbers and renumbers duplicates", () => {
    const doc = importDoc({
      columns: [{ name: "A", cards: [{ title: "x", number: 5 }, { title: "y", number: 5 }, { title: "z" }] }],
    });
    const numbers = doc.columns[0]!.cardIds.map((id) => doc.cards[id]!.number);
    expect(numbers).toEqual([5, 6, 7]);
    expect(doc.nextCardNumber).toBe(8);
  });
});

describe("resolveCardRef", () => {
  const doc = run([{ type: "addCard", columnId: "a", card: card("1234567890123456") }], base);

  test("resolves card numbers in any form", () => {
    expect(resolveCardRef(doc, 2)).toBe("c2");
    expect(resolveCardRef(doc, "2")).toBe("c2");
    expect(resolveCardRef(doc, "#2")).toBe("c2");
    expect(resolveCardRef(doc, 99)).toBeNull();
  });

  test("keeps an all-digit card id as an id", () => {
    expect(resolveCardRef(doc, "1234567890123456")).toBe("1234567890123456");
  });

  test("passes other strings through", () => {
    expect(resolveCardRef(doc, "c3")).toBe("c3");
  });
});

describe("card run status", () => {
  const running = { state: "running" as const, sessionId: "s1", machine: "Mac", person: "ryan" };

  test("setCardRun records the run without counting as an edit", () => {
    const doc = applyOp(base, { type: "setCardRun", id: "c1", run: running }, 5000);
    expect(doc.cards.c1!.run).toEqual({ ...running, updatedAt: 5000 });
    expect(doc.cards.c1!.updatedAt).toBe(base.cards.c1!.updatedAt);
  });

  test("setCardRun with null clears it, and clearing nothing changes nothing", () => {
    const doc = applyOp(base, { type: "setCardRun", id: "c1", run: running }, 5000);
    expect(applyOp(doc, { type: "setCardRun", id: "c1", run: null }, 6000).cards.c1!.run).toBeUndefined();
    expect(applyOp(base, { type: "setCardRun", id: "c1", run: null }, 6000)).toBe(base);
  });

  test("sanitizeOp accepts known states and trims fields", () => {
    expect(sanitizeOp({ type: "setCardRun", id: "c1", run: { state: "needs-you", sessionId: " s ", machine: "M", person: "p" } })).toEqual({
      type: "setCardRun",
      id: "c1",
      run: { state: "needs-you", sessionId: "s", machine: "M", person: "p" },
    });
    expect(sanitizeOp({ type: "setCardRun", id: "c1", run: null })).toEqual({ type: "setCardRun", id: "c1", run: null });
    expect(sanitizeOp({ type: "setCardRun", id: "c1", run: { state: "dancing" } })).toBeNull();
  });

  test("imports drop runs, which only mean something to the app that reported them", () => {
    const doc = applyOp(base, { type: "setCardRun", id: "c1", run: running }, 5000);
    const imported = importDoc(exportDoc(doc));
    expect(Object.values(imported.cards).some((c) => c.run)).toBe(false);
  });
});
