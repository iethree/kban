import { describe, expect, test } from "bun:test";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import type { ConnectionState } from "../src/ipc/contract";
import {
  boardNotices,
  mergeBoards,
  roleColumnId,
  roleOf,
  routeOp,
  splitCardId,
  unifiedCardId,
  writableProjects,
  type BoardSource,
  type Routed,
} from "../src/renderer/unified-board";

function board(title: string, columns: [string, string[]][], color = "#386de6"): Doc {
  let d = applyOp(emptyDoc(), { type: "init", title, description: "", color, columns: columns.map(([name], i) => ({ id: `col${i}`, name })) }, 0);
  columns.forEach(([, cards], i) => {
    for (const id of cards) d = applyOp(d, { type: "addCard", columnId: `col${i}`, card: { id, title: `${title} ${id}`, description: "", priority: "none", size: "none", assignee: "" } }, 0);
  });
  return d;
}

const state = (doc: Doc | null, patch: Partial<ConnectionState> = {}): ConnectionState => ({
  doc,
  status: "open",
  peers: 1,
  pendingCount: 0,
  keyProblem: null,
  readOnly: false,
  rejected: null,
  ...patch,
});

const source = (projectId: string, doc: Doc | null, patch: Partial<ConnectionState> = {}): BoardSource => ({
  projectId,
  title: `App title ${projectId}`,
  state: state(doc, patch),
});

const ids = (doc: Doc, role: Parameters<typeof roleColumnId>[0]) => doc.columns.find((c) => c.id === roleColumnId(role))!.cardIds;

function setup(sources: BoardSource[], newCardProject: string | null = null) {
  const merged = mergeBoards(sources);
  return { merged, route: (op: Op) => routeOp(op, { board: merged, sources: new Map(sources.map((s) => [s.projectId, s])), newCardProject }) };
}

const ok = (routed: Routed | null) => {
  if (!routed?.ok) throw new Error(`Expected a routed op, got ${JSON.stringify(routed)}`);
  return routed;
};

describe("merging boards", () => {
  test("columns map by role, not name: picked icons win, review folds into progress", () => {
    expect(roleOf({ id: "a", name: "Icebox", cardIds: [] })).toBe("backlog");
    expect(roleOf({ id: "a", name: "Up next", cardIds: [] })).toBe("todo");
    expect(roleOf({ id: "a", name: "Doing", cardIds: [] })).toBe("in-progress");
    expect(roleOf({ id: "a", name: "In review", cardIds: [] })).toBe("in-progress");
    expect(roleOf({ id: "a", name: "Shipped", cardIds: [] })).toBe("done");
    expect(roleOf({ id: "a", name: "Won't do", cardIds: [] })).toBe("cancelled");
    expect(roleOf({ id: "a", name: "Parked", icon: "cancelled", cardIds: [] })).toBe("cancelled");
  });

  test("every board's cards land in the five shared columns, grouped by project, keeping their numbers", () => {
    const a = board("Alpha", [["Backlog", ["a1"]], ["Todo", ["a2", "a3"]], ["Doing", ["a4"]], ["Review", ["a5"]], ["Done", ["a6"]]]);
    const b = board("Beta", [["Next", ["b1"]], ["In progress", ["b2"]], ["Complete", ["b3"]], ["Cancelled", ["b4"]]]);
    const { doc, projects } = mergeBoards([source("pa", a), source("pb", b)]);

    expect(doc.columns.map((c) => c.name)).toEqual(["Backlog", "To do", "In progress", "Done", "Cancelled"]);
    const u = (p: string, c: string) => unifiedCardId(p, c);
    expect(ids(doc, "backlog")).toEqual([u("pa", "a1")]);
    expect(ids(doc, "todo")).toEqual([u("pa", "a2"), u("pa", "a3"), u("pb", "b1")]);
    expect(ids(doc, "in-progress")).toEqual([u("pa", "a4"), u("pa", "a5"), u("pb", "b2")]);
    expect(ids(doc, "done")).toEqual([u("pa", "a6"), u("pb", "b3")]);
    expect(ids(doc, "cancelled")).toEqual([u("pb", "b4")]);

    const b1 = doc.cards[u("pb", "b1")]!;
    expect(b1.id).toBe(u("pb", "b1"));
    expect(b1.number).toBe(b.cards.b1!.number);
    expect(b1.title).toBe("Beta b1");
    expect(projects.get(u("pb", "b1"))).toMatchObject({ projectId: "pb", title: "Beta", color: "#386de6" });
  });

  test("the same board card keeps the same merged copy, so unchanged cards don't redraw", () => {
    const a = board("Alpha", [["Todo", ["a1", "a2"]]]);
    const first = mergeBoards([source("pa", a)]).doc;
    const moved = applyOp(a, { type: "updateCard", id: "a2", patch: { title: "Renamed" } }, 1);
    const second = mergeBoards([source("pa", moved)]).doc;
    expect(second.cards[unifiedCardId("pa", "a1")]).toBe(first.cards[unifiedCardId("pa", "a1")]!);
    expect(second.cards[unifiedCardId("pa", "a2")]!.title).toBe("Renamed");
  });

  test("boards still loading, locked or not set up add no cards; offline boards show what they had", () => {
    const a = board("Alpha", [["Todo", ["a1"]]]);
    const off = board("Offline", [["Todo", ["o1"]]]);
    const { doc } = mergeBoards([
      source("pa", a),
      source("loading", null, { status: "connecting" }),
      source("locked", null, { status: "locked", keyProblem: "required" }),
      source("empty", emptyDoc()),
      source("off", off, { status: "offline" }),
    ]);
    expect(ids(doc, "todo")).toEqual([unifiedCardId("pa", "a1"), unifiedCardId("off", "o1")]);
  });

  test("unified card ids split back into project and card", () => {
    expect(splitCardId(unifiedCardId("p1", "card:with:colons"))).toEqual({ projectId: "p1", cardId: "card:with:colons" });
    expect(splitCardId("role:todo")).toEqual({ projectId: "role", cardId: "todo" });
    expect(splitCardId("nocolon")).toBeNull();
  });
});

describe("routing edits to each board", () => {
  const a = () => board("Alpha", [["Backlog", []], ["Todo", ["a1", "a2"]], ["Doing", ["a3"]], ["Done", []]]);
  const b = () => board("Beta", [["Todo", ["b1", "b2"]], ["Doing", []], ["Ready for review", ["b3"]], ["Done", []]]);

  test("card edits strip the project from the id and go to that board", () => {
    const { route } = setup([source("pa", a()), source("pb", b())]);
    const u = unifiedCardId("pb", "b1");
    for (const op of [
      { type: "updateCard", id: u, patch: { title: "x" } },
      { type: "deleteCard", id: u },
      { type: "claimCard", id: u, assignee: "claude" },
      { type: "addComment", id: u, comment: { id: "c", author: "", by: "user", text: "hi" } },
      { type: "readComments", id: u, by: "user" },
      { type: "deleteComment", id: u, commentId: "c" },
      { type: "appendToCard", id: u, text: "note" },
    ] as Op[]) {
      expect(ok(route(op))).toEqual({ ok: true, projectId: "pb", op: { ...op, id: "b1" } as Op });
    }
  });

  test("a move to another shared column goes to that board's column for the role", () => {
    const { route } = setup([source("pa", a()), source("pb", b())]);
    const routed = ok(route({ type: "moveCard", id: unifiedCardId("pa", "a1"), columnId: roleColumnId("done"), index: 0 }));
    expect(routed).toEqual({ ok: true, projectId: "pa", op: { type: "moveCard", id: "a1", columnId: "col3", index: 0 } });
  });

  test("the drop position becomes a position among the same board's cards", () => {
    const pa = a();
    const pb = b();
    const sources = [source("pa", pa), source("pb", pb)];
    const { merged, route } = setup(sources);
    // In progress reads [a3, b3]: b3 dropped before a3 has no Beta card above or below it → end of Beta's Doing column.
    expect(ids(merged.doc, "in-progress")).toEqual([unifiedCardId("pa", "a3"), unifiedCardId("pb", "b3")]);
    // To do reads [a1, a2, b1, b2]. Dropping b2 at the top puts it before b1, Beta's first card.
    expect(ok(route({ type: "moveCard", id: unifiedCardId("pb", "b2"), columnId: roleColumnId("todo"), index: 0 })).op).toEqual({
      type: "moveCard",
      id: "b2",
      columnId: "col0",
      index: 0,
    });
    // Dropping a1 at the very bottom (after Beta's cards) puts it after a2, the last Alpha card above.
    expect(ok(route({ type: "moveCard", id: unifiedCardId("pa", "a1"), columnId: roleColumnId("todo"), index: 3 })).op).toEqual({
      type: "moveCard",
      id: "a1",
      columnId: "col1",
      index: 1,
    });
    // Moving b1 into In progress, between a3 and b3, goes before b3 in Beta's "Doing" column (the first in-progress one).
    const into = ok(route({ type: "moveCard", id: unifiedCardId("pb", "b1"), columnId: roleColumnId("in-progress"), index: 1 }));
    expect(into.op).toEqual({ type: "moveCard", id: "b1", columnId: "col1", index: 0 });
  });

  test("applying the routed move and merging again shows the card where it was dropped", () => {
    let pa = a();
    const pb = b();
    const { route } = setup([source("pa", pa), source("pb", pb)]);
    const routed = ok(route({ type: "moveCard", id: unifiedCardId("pa", "a2"), columnId: roleColumnId("todo"), index: 0 }));
    pa = applyOp(pa, routed.op, 1);
    const again = mergeBoards([source("pa", pa), source("pb", pb)]).doc;
    expect(ids(again, "todo")).toEqual(["pa:a2", "pa:a1", "pb:b1", "pb:b2"]);
  });

  test("reordering within a shared column keeps the card in its own board column", () => {
    // Beta's "Ready for review" and "Doing" are both In progress; b3 stays in review when reordered.
    const pb = applyOp(b(), { type: "addCard", columnId: "col1", card: { id: "b4", title: "b4", description: "", priority: "none", size: "none", assignee: "" } }, 0);
    const { merged, route } = setup([source("pb", pb)]);
    expect(ids(merged.doc, "in-progress")).toEqual(["pb:b4", "pb:b3"]);
    const routed = ok(route({ type: "moveCard", id: "pb:b3", columnId: roleColumnId("in-progress"), index: 0 }));
    expect(routed.op).toEqual({ type: "moveCard", id: "b3", columnId: "col2", index: 0 });
  });

  test("a move to a role the board has no column for is refused", () => {
    const { route } = setup([source("pa", a())]);
    expect(route({ type: "moveCard", id: "pa:a1", columnId: roleColumnId("cancelled"), index: 0 })).toEqual({
      ok: false,
      error: "Alpha has no Cancelled column.",
    });
  });

  test("new cards go to the picked project's column for the role, at its end", () => {
    const { route } = setup([source("pa", a()), source("pb", b())], "pb");
    const card = { id: "new", title: "New", description: "", priority: "none", size: "none", assignee: "" } as const;
    expect(ok(route({ type: "addCard", columnId: roleColumnId("todo"), index: 2, card }))).toEqual({
      ok: true,
      projectId: "pb",
      op: { type: "addCard", columnId: "col0", card },
    });
    expect(route({ type: "addCard", columnId: roleColumnId("backlog"), card })).toEqual({ ok: false, error: "Beta has no Backlog column." });
    expect(setup([source("pa", a())], null).route({ type: "addCard", columnId: roleColumnId("todo"), card })).toEqual({
      ok: false,
      error: "Pick a project for new cards first.",
    });
  });

  test("edits to read-only or locked boards are refused with the reason", () => {
    const { route } = setup([source("ro", a(), { readOnly: true }), source("locked", null, { status: "locked" })]);
    expect(route({ type: "updateCard", id: "ro:a1", patch: { title: "x" } })).toEqual({
      ok: false,
      error: "Alpha is read-only here: this Mac has no key for it.",
    });
    expect(route({ type: "deleteCard", id: "locked:x" })).toEqual({ ok: false, error: "App title locked needs a key. Open the project to enter one." });
  });

  test("offline boards still take edits, which send when they reconnect", () => {
    const { route } = setup([source("pa", a(), { status: "offline" })]);
    expect(ok(route({ type: "updateCard", id: "pa:a1", patch: { priority: "high" } })).projectId).toBe("pa");
  });

  test("column edits are refused: the columns are shared", () => {
    const { route } = setup([source("pa", a())]);
    for (const op of [
      { type: "renameColumn", id: roleColumnId("todo"), name: "x" },
      { type: "deleteColumn", id: roleColumnId("todo") },
      { type: "moveColumn", id: roleColumnId("todo"), index: 2 },
      { type: "addColumn", id: "x", name: "x" },
      { type: "setColumnIcon", id: roleColumnId("todo"), icon: "done" },
    ] as Op[]) {
      expect(route(op)?.ok).toBe(false);
    }
    expect(route({ type: "updateProject", title: "x" })).toBeNull();
  });
});

describe("board notices", () => {
  test("lists boards loading, offline, locked, read-only and not set up; only loaded, editable boards take new cards", () => {
    const a = board("Alpha", [["Todo", []]]);
    const sources = [
      source("pa", a),
      source("loading", null),
      source("off", board("Off", [["Todo", []]]), { status: "offline" }),
      source("locked", null, { status: "locked" }),
      source("ro", board("Viewer", [["Todo", []]]), { readOnly: true }),
      source("empty", emptyDoc()),
    ];
    expect(boardNotices(sources)).toEqual({
      loading: ["App title loading"],
      offline: ["Off"],
      locked: ["App title locked"],
      readOnly: ["Viewer"],
      empty: ["App title empty"],
    });
    expect(writableProjects(sources)).toEqual(["pa", "off"]);
  });
});
