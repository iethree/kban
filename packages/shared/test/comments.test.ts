import { describe, expect, test } from "bun:test";
import { describeOp } from "@kban/shared/activity";
import { applyOp, emptyDoc, unreadComments } from "@kban/shared/reducer";
import { LIMITS, type Doc, type Op } from "@kban/shared/types";
import { exportDoc, importDoc, sanitizeOp } from "@kban/shared/validate";

const run = (ops: Op[], doc: Doc = emptyDoc()) => ops.reduce((d, op, i) => applyOp(d, op, 1000 + i), doc);
const card = (id: string) => ({ id, title: id, description: "", priority: "none" as const, size: "none" as const, assignee: "" });
const base = run([
  { type: "init", title: "P", description: "", columns: [{ id: "a", name: "A" }] },
  { type: "addCard", columnId: "a", card: card("c1") },
]);
const comment = (id: string, by: "user" | "agent", text = id): Op => ({ type: "addComment", id: "c1", comment: { id, author: by === "user" ? "Ryan" : "claude", by, text } });

describe("comment ops", () => {
  test("addComment appends, stamps the time, and ignores repeats, blanks and unknown cards", () => {
    const doc = run([comment("k1", "user"), comment("k2", "agent")], base);
    expect(doc.cards.c1!.comments).toEqual([
      { id: "k1", author: "Ryan", by: "user", text: "k1", createdAt: 1000 },
      { id: "k2", author: "claude", by: "agent", text: "k2", createdAt: 1001 },
    ]);
    expect(doc.cards.c1!.updatedAt).toBe(1001);
    expect(applyOp(doc, comment("k1", "user", "again"), 5)).toBe(doc);
    expect(applyOp(doc, comment("k3", "user", "  "), 5)).toBe(doc);
    expect(applyOp(doc, { ...comment("k3", "user"), id: "nope" } as Op, 5)).toBe(doc);
  });

  test("a card holds at most LIMITS.commentsPerCard comments", () => {
    const full = run(Array.from({ length: LIMITS.commentsPerCard }, (_, i) => comment(`k${i}`, "user")), base);
    expect(full.cards.c1!.comments).toHaveLength(LIMITS.commentsPerCard);
    expect(applyOp(full, comment("more", "user"), 0)).toBe(full);
  });

  test("readComments marks the other side's unread comments read, without counting as an edit", () => {
    const doc = run([comment("k1", "user"), comment("k2", "agent"), comment("k3", "user")], base);
    expect(unreadComments(doc.cards.c1!, "agent").map((c) => c.id)).toEqual(["k1", "k3"]);
    expect(unreadComments(doc.cards.c1!, "user").map((c) => c.id)).toEqual(["k2"]);

    const read = applyOp(doc, { type: "readComments", id: "c1", by: "agent" }, 5000);
    expect(read.cards.c1!.comments!.map((c) => c.readAt)).toEqual([5000, undefined, 5000]);
    expect(read.cards.c1!.updatedAt).toBe(doc.cards.c1!.updatedAt);
    expect(read.updatedAt).toBe(doc.updatedAt);
    expect(unreadComments(read.cards.c1!, "agent")).toEqual([]);
    // Nothing left to read: no change, so nothing is saved or sent.
    expect(applyOp(read, { type: "readComments", id: "c1", by: "agent" }, 6000)).toBe(read);
    // A read stays at the time it happened.
    const later = run([comment("k4", "user")], read);
    expect(applyOp(later, { type: "readComments", id: "c1", by: "agent" }, 7000).cards.c1!.comments!.map((c) => c.readAt)).toEqual([5000, undefined, 5000, 7000]);
  });

  test("deleteComment removes one comment, and the list when it's the last", () => {
    const doc = run([comment("k1", "user"), comment("k2", "agent")], base);
    const one = applyOp(doc, { type: "deleteComment", id: "c1", commentId: "k1" }, 9);
    expect(one.cards.c1!.comments!.map((c) => c.id)).toEqual(["k2"]);
    const none = applyOp(one, { type: "deleteComment", id: "c1", commentId: "k2" }, 9);
    expect(none.cards.c1!.comments).toBeUndefined();
    expect(applyOp(none, { type: "deleteComment", id: "c1", commentId: "k2" }, 9)).toBe(none);
  });

  test("editComment replaces the text, marks it edited and unread again, and ignores no-ops", () => {
    const doc = run([comment("k1", "user", "Use v1"), comment("k2", "agent"), { type: "readComments", id: "c1", by: "agent" }], base);
    expect(doc.cards.c1!.comments![0]!.readAt).toBe(1002);
    const edited = applyOp(doc, { type: "editComment", id: "c1", commentId: "k1", text: "Use v2" }, 5000);
    expect(edited.cards.c1!.comments![0]).toEqual({ id: "k1", author: "Ryan", by: "user", text: "Use v2", createdAt: 1000, editedAt: 5000 });
    expect(edited.cards.c1!.comments![1]).toEqual(doc.cards.c1!.comments![1]!);
    expect(edited.cards.c1!.updatedAt).toBe(5000);
    // An agent that read the old text has to read the new one.
    expect(unreadComments(edited.cards.c1!, "agent").map((c) => c.id)).toEqual(["k1"]);

    expect(applyOp(edited, { type: "editComment", id: "c1", commentId: "k1", text: "Use v2" }, 6000)).toBe(edited);
    expect(applyOp(edited, { type: "editComment", id: "c1", commentId: "k1", text: "  " }, 6000)).toBe(edited);
    expect(applyOp(edited, { type: "editComment", id: "c1", commentId: "nope", text: "x" }, 6000)).toBe(edited);
    expect(applyOp(edited, { type: "editComment", id: "nope", commentId: "k1", text: "x" }, 6000)).toBe(edited);
  });

  test("only adding a comment appears in the activity feed", () => {
    const added = run([comment("k1", "user", "Please use **v2**")], base);
    expect(describeOp(base, added, comment("k1", "user", "Please use **v2**"))).toEqual([
      { kind: "card.commented", card: { id: "c1", number: 1, title: "c1" }, author: "Ryan", text: "Please use **v2**" },
    ]);
    const read: Op = { type: "readComments", id: "c1", by: "agent" };
    expect(describeOp(added, applyOp(added, read, 9), read)).toEqual([]);
    const del: Op = { type: "deleteComment", id: "c1", commentId: "k1" };
    expect(describeOp(added, applyOp(added, del, 9), del)).toEqual([]);
    const edit: Op = { type: "editComment", id: "c1", commentId: "k1", text: "Use v3" };
    expect(describeOp(added, applyOp(added, edit, 9), edit)).toEqual([]);
  });
});

describe("validating comments", () => {
  test("sanitizeOp checks ids and text, trims the author and defaults `by` to user", () => {
    expect(sanitizeOp({ type: "addComment", id: "c1", comment: { id: "k1", author: "  Ryan ", by: "robot", text: "hi" } })).toEqual({
      type: "addComment",
      id: "c1",
      comment: { id: "k1", author: "Ryan", by: "user", text: "hi" },
    });
    expect(sanitizeOp({ type: "addComment", id: "c1", comment: { id: "k1", text: " " } })).toBeNull();
    expect(sanitizeOp({ type: "addComment", id: "c1", comment: { text: "hi" } })).toBeNull();
    expect((sanitizeOp({ type: "addComment", id: "c1", comment: { id: "k", text: "x".repeat(LIMITS.comment + 5) } }) as any).comment.text).toHaveLength(LIMITS.comment);
    expect(sanitizeOp({ type: "readComments", id: "c1", by: "agent" })).toEqual({ type: "readComments", id: "c1", by: "agent" });
    expect(sanitizeOp({ type: "readComments", id: "c1" })).toEqual({ type: "readComments", id: "c1", by: "user" });
    expect(sanitizeOp({ type: "deleteComment", id: "c1" })).toBeNull();
    expect(sanitizeOp({ type: "editComment", id: "c1", commentId: "k1", text: "new", by: "agent" })).toEqual({ type: "editComment", id: "c1", commentId: "k1", text: "new" });
    expect(sanitizeOp({ type: "editComment", id: "c1", commentId: "k1", text: " " })).toBeNull();
    expect(sanitizeOp({ type: "editComment", id: "c1", text: "new" })).toBeNull();
    expect((sanitizeOp({ type: "editComment", id: "c1", commentId: "k1", text: "x".repeat(LIMITS.comment + 5) }) as any).text).toHaveLength(LIMITS.comment);
  });

  test("export and import keep comments and drop malformed ones", () => {
    const doc = run(
      [comment("k1", "user"), comment("k2", "agent"), { type: "readComments", id: "c1", by: "agent" }, { type: "editComment", id: "c1", commentId: "k2", text: "edited" }],
      base,
    );
    expect(doc.cards.c1!.comments![1]!.editedAt).toBe(1003);
    const back = importDoc(JSON.parse(JSON.stringify(exportDoc(doc))));
    expect(back.cards.c1!.comments).toEqual(doc.cards.c1!.comments);

    const file = exportDoc(base);
    (file.project.columns[0]!.cards[0] as any).comments = [{ text: "kept" }, { text: "" }, "junk", { id: "x", text: "a" }, { id: "x", by: "agent", text: "b" }];
    const imported = importDoc(file, 42).cards.c1!.comments!;
    expect(imported.map((c) => [c.text, c.by, c.createdAt])).toEqual([
      ["kept", "user", 42],
      ["a", "user", 42],
      ["b", "agent", 42],
    ]);
    expect(new Set(imported.map((c) => c.id)).size).toBe(3);
  });
});
