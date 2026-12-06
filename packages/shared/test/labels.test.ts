import { describe, expect, test } from "bun:test";
import { describeOp, labelDiff, mergeActivity, type ActivityEntry } from "@kban/shared/activity";
import { LABEL_COLORS, isLabelColor, labelColor } from "@kban/shared/colors";
import { labelCounts, spellLabels } from "@kban/shared/labels";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import { LIMITS, type Doc, type Op } from "@kban/shared/types";
import { cleanLabels, exportDoc, importDoc, sanitizeOp } from "@kban/shared/validate";

const run = (ops: Op[], doc: Doc = emptyDoc()) => ops.reduce((d, op, i) => applyOp(d, op, 1000 + i), doc);
const card = (id: string, labels?: string[]) => ({ id, title: id, description: "", priority: "none" as const, size: "none" as const, assignee: "", ...(labels ? { labels } : {}) });

const base = run([
  { type: "init", title: "P", description: "", columns: [{ id: "a", name: "A" }] },
  { type: "addCard", columnId: "a", card: card("c1", ["bug", "ui"]) },
  { type: "addCard", columnId: "a", card: card("c2", ["bug"]) },
  { type: "addCard", columnId: "a", card: card("c3") },
]);

describe("cleanLabels", () => {
  test("trims, collapses spaces, drops blanks and case-insensitive repeats", () => {
    expect(cleanLabels(["  bug ", "Bug", "", "needs   design", "UI"])).toEqual(["bug", "needs design", "UI"]);
  });

  test("accepts a comma-separated string", () => {
    expect(cleanLabels("bug, ui,,")).toEqual(["bug", "ui"]);
    expect(cleanLabels("")).toEqual([]);
  });

  test("caps the length of each label and how many a card has", () => {
    expect(cleanLabels(["x".repeat(100)])![0]).toHaveLength(LIMITS.label);
    expect(cleanLabels(Array.from({ length: 30 }, (_, i) => `l${i}`))).toHaveLength(LIMITS.labelsPerCard);
  });

  test("rejects anything but strings", () => {
    expect(cleanLabels([1])).toBeUndefined();
    expect(cleanLabels(null)).toBeUndefined();
  });
});

describe("label ops", () => {
  test("addCard keeps labels only when there are some", () => {
    const op = sanitizeOp({ type: "addCard", columnId: "a", card: { id: "x", title: "T", labels: ["bug", "bug"] } });
    expect(op).toMatchObject({ card: { labels: ["bug"] } });
    const bare = sanitizeOp({ type: "addCard", columnId: "a", card: { id: "x", title: "T", labels: [] } });
    expect(bare && bare.type === "addCard" && "labels" in bare.card).toBe(false);
  });

  test("updateCard sets the whole list", () => {
    const op = sanitizeOp({ type: "updateCard", id: "c1", patch: { labels: ["ui"] } })!;
    expect(run([op], base).cards.c1!.labels).toEqual(["ui"]);
    expect(sanitizeOp({ type: "updateCard", id: "c1", patch: { labels: [{}] } })).toBeNull();
  });

  test("setLabelColor takes only the label colours", () => {
    expect(sanitizeOp({ type: "setLabelColor", name: " bug ", color: "#E5484D" })).toEqual({ type: "setLabelColor", name: "bug", color: "#e5484d" });
    expect(sanitizeOp({ type: "setLabelColor", name: "bug", color: "#123456" })).toBeNull();
    expect(sanitizeOp({ type: "setLabelColor", name: " ", color: "#e5484d" })).toBeNull();
    // Ink is a project colour but not a label colour.
    expect(isLabelColor("#1b1b19")).toBe(false);
  });

  test("setLabelColor stores the pick, and repeating it changes nothing", () => {
    const doc = run([{ type: "setLabelColor", name: "bug", color: "#e5484d" }], base);
    expect(doc.labelColors).toEqual({ bug: "#e5484d" });
    expect(applyOp(doc, { type: "setLabelColor", name: "bug", color: "#e5484d" }, 5000)).toBe(doc);
  });
});

describe("labelColor", () => {
  test("uses the picked colour, otherwise a stable one from the name", () => {
    expect(labelColor({ bug: "#2f9e5b" }, "bug")).toBe("#2f9e5b");
    const auto = labelColor(undefined, "bug");
    expect(LABEL_COLORS).toContain(auto);
    expect(labelColor({}, "BUG")).toBe(auto);
    expect(labelColor({}, "constructor")).toBeString();
  });
});

describe("project labels", () => {
  test("counts each label's cards", () => {
    expect([...labelCounts(base.cards)]).toEqual([
      ["bug", 2],
      ["ui", 1],
    ]);
  });

  test("spells names the way the project already does", () => {
    expect(spellLabels(base.cards, ["BUG", "Ui", "new"])).toEqual(["bug", "ui", "new"]);
  });
});

describe("labels in the activity feed", () => {
  test("an edit reports labels before and after", () => {
    const op: Op = { type: "updateCard", id: "c3", patch: { labels: ["ui"] } };
    expect(describeOp(base, applyOp(base, op, 2000), op)).toEqual([
      { kind: "card.edited", card: { id: "c3", number: 3, title: "c3" }, changes: { labels: [[], ["ui"]] } },
    ]);
  });

  test("label colours stay out of the feed", () => {
    const op: Op = { type: "setLabelColor", name: "bug", color: "#e5484d" };
    expect(describeOp(base, applyOp(base, op, 2000), op)).toEqual([]);
  });

  test("merged edits span the burst, and an undone change disappears", () => {
    const edited = (labels: [string[], string[]], at: number): ActivityEntry =>
      ({ kind: "card.edited", card: { id: "c1", number: 1, title: "T" }, changes: { labels }, at, seq: 1 }) as ActivityEntry;
    const merged = mergeActivity(edited([["bug"], ["bug", "ui"]], 0), edited([["bug", "ui"], ["ui"]], 10), 10);
    expect(merged).toMatchObject({ changes: { labels: [["bug"], ["ui"]] } });
    const undone = mergeActivity(edited([["bug"], ["bug", "ui"]], 0), edited([["bug", "ui"], ["bug"]], 10), 10);
    expect(undone!.kind === "card.edited" && undone!.changes).toEqual({});
  });

  test("labelDiff", () => {
    expect(labelDiff(["bug", "ui"], ["ui", "docs"])).toEqual({ added: ["docs"], removed: ["bug"] });
  });
});

test("export and import keep labels and their colours", () => {
  const doc = run([{ type: "setLabelColor", name: "bug", color: "#e5484d" }], base);
  const back = importDoc(JSON.parse(JSON.stringify(exportDoc(doc))));
  expect(back.labelColors).toEqual({ bug: "#e5484d" });
  expect(Object.values(back.cards).map((c) => c.labels)).toEqual([["bug", "ui"], ["bug"], undefined]);
  expect(importDoc({ columns: [], labelColors: { bug: "#123456", ok: "#e5484d" } }).labelColors).toEqual({ ok: "#e5484d" });
});
