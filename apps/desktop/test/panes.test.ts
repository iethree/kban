import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LAYOUT,
  dragRows,
  dropAt,
  dropEdge,
  dropLabel,
  dropRect,
  loadLayout,
  movePane,
  normalizeLayout,
  rowShares,
  saveLayout,
  visibleColumns,
  type PaneLayout,
  type Panes,
} from "../src/renderer/panes";

const ALL: Panes = { board: true, chat: true, terminal: true, code: true, github: true, commands: true };

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v) };
}

describe("normalizeLayout", () => {
  test("keeps a good layout as it is", () => {
    const layout: PaneLayout = [["chat", "terminal"], ["board"], ["code", "github"], ["commands"]];
    expect(normalizeLayout(layout)).toEqual(layout);
  });

  test("falls back to the default row order for anything else", () => {
    expect(normalizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout("board")).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout([["board", 3]])).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout([["board"], ["browser"]])).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout([["board", "chat"], ["chat"]])).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout([[], []])).toEqual(DEFAULT_LAYOUT);
  });

  test("drops empty columns and gives panes it leaves out a column at the right", () => {
    expect(normalizeLayout([[], ["chat", "board"], []])).toEqual([["chat", "board"], ["terminal"], ["code"], ["github"], ["commands"]]);
  });

  test("the default is the old row order, one pane per column", () => {
    expect(DEFAULT_LAYOUT).toEqual([["board"], ["chat"], ["terminal"], ["code"], ["github"], ["commands"]]);
  });
});

describe("visibleColumns", () => {
  test("leaves out hidden panes and the columns they empty", () => {
    const layout: PaneLayout = [["board"], ["chat", "terminal"], ["code"], ["github"]];
    expect(visibleColumns(layout, { ...ALL, terminal: false, code: false })).toEqual([["board"], ["chat"], ["github"]]);
  });

  test("a hidden pane keeps its place for when it's shown again", () => {
    const layout: PaneLayout = [["board"], ["chat", "terminal"]];
    expect(visibleColumns(layout, { ...ALL, terminal: false })).toEqual([["board"], ["chat"]]);
    expect(visibleColumns(layout, ALL)).toEqual(layout);
  });
});

describe("movePane", () => {
  const start: PaneLayout = [["board"], ["chat"], ["terminal"], ["code"], ["github"]];

  test("left and right put the pane in a new column beside the target's", () => {
    expect(movePane(start, "github", "board", "left")).toEqual([["github"], ["board"], ["chat"], ["terminal"], ["code"]]);
    expect(movePane(start, "github", "board", "right")).toEqual([["board"], ["github"], ["chat"], ["terminal"], ["code"]]);
  });

  test("top and bottom stack the pane above or below the target", () => {
    expect(movePane(start, "terminal", "chat", "top")).toEqual([["board"], ["terminal", "chat"], ["code"], ["github"]]);
    expect(movePane(start, "terminal", "chat", "bottom")).toEqual([["board"], ["chat", "terminal"], ["code"], ["github"]]);
  });

  test("stacks in the middle of a column", () => {
    const layout: PaneLayout = [["board"], ["chat", "terminal"], ["code"], ["github"]];
    expect(movePane(layout, "github", "terminal", "top")).toEqual([["board"], ["chat", "github", "terminal"], ["code"]]);
  });

  test("moving a pane out of a stack leaves the rest of the stack", () => {
    const layout: PaneLayout = [["board"], ["chat", "terminal"], ["code"], ["github"]];
    expect(movePane(layout, "terminal", "board", "left")).toEqual([["terminal"], ["board"], ["chat"], ["code"], ["github"]]);
  });

  test("removes the column it leaves empty", () => {
    expect(movePane(start, "chat", "code", "bottom")).toEqual([["board"], ["terminal"], ["code", "chat"], ["github"]]);
  });

  test("moves within its own column", () => {
    const layout: PaneLayout = [["board", "chat", "terminal"], ["code"], ["github"]];
    expect(movePane(layout, "board", "terminal", "bottom")).toEqual([["chat", "terminal", "board"], ["code"], ["github"]]);
    expect(movePane(layout, "terminal", "chat", "right")).toEqual([["board", "chat"], ["terminal"], ["code"], ["github"]]);
  });

  test("dropping a pane on itself changes nothing", () => {
    expect(movePane(start, "board", "board", "right")).toBe(start);
  });

  test("doesn't change the layout it's given", () => {
    const layout: PaneLayout = [["board"], ["chat", "terminal"], ["code"], ["github"]];
    const copy = structuredClone(layout);
    movePane(layout, "code", "chat", "top");
    expect(layout).toEqual(copy);
  });
});

describe("dropEdge", () => {
  const rect = { left: 0, top: 0, width: 200, height: 100 };
  test("is the edge nearest the pointer, relative to the pane's size", () => {
    expect(dropEdge(rect, 10, 50)).toBe("left");
    expect(dropEdge(rect, 190, 50)).toBe("right");
    expect(dropEdge(rect, 100, 5)).toBe("top");
    expect(dropEdge(rect, 100, 95)).toBe("bottom");
  });
});

describe("saved layouts", () => {
  test("round-trip through storage", () => {
    const storage = memoryStorage();
    const layout: PaneLayout = [["chat", "board"], ["terminal"], ["code"], ["github", "commands"]];
    saveLayout(storage, "k", layout);
    expect(loadLayout(storage, "k")).toEqual(layout);
  });

  test("a corrupt one loads as the default", () => {
    expect(loadLayout(memoryStorage({ k: "{not json" }), "k")).toEqual(DEFAULT_LAYOUT);
    expect(loadLayout(memoryStorage(), "k")).toEqual(DEFAULT_LAYOUT);
  });
});

describe("stacked pane heights", () => {
  test("share the column equally until dragged", () => {
    expect(rowShares(["a", "b"], {})).toEqual([0.5, 0.5]);
    expect(rowShares(["a", "b", "c"], { a: 2 })).toEqual([0.5, 0.25, 0.25]);
  });

  test("dragging a handle moves height between the two panes beside it", () => {
    // 201px tall with one 1px handle: 100px each.
    const next = dragRows(["a", "b"], {}, 0, 50, 201, 50);
    expect(next.a! * 200).toBeCloseTo(150);
    expect(next.b! * 200).toBeCloseTo(50);
  });

  test("neither pane gets shorter than the minimum", () => {
    const next = dragRows(["a", "b"], {}, 0, 500, 201, 40);
    expect(next.b! * 200).toBeCloseTo(40);
    const up = dragRows(["a", "b"], {}, 0, -500, 201, 40);
    expect(up.a! * 200).toBeCloseTo(40);
  });

  test("leaves the other panes in the column as they were", () => {
    const next = dragRows(["a", "b", "c"], {}, 1, 10, 302, 20);
    const shares = rowShares(["a", "b", "c"], next);
    expect(shares[0]! * 300).toBeCloseTo(100);
    expect(shares[1]! * 300).toBeCloseTo(110);
    expect(shares[2]! * 300).toBeCloseTo(90);
  });
});

describe("drag feedback", () => {
  const rects = [
    { id: "board", rect: { left: 0, top: 0, width: 200, height: 100 } },
    { id: "chat", rect: { left: 201, top: 0, width: 100, height: 100 } },
  ];

  test("the drop under the pointer comes from the rects measured when the drag began", () => {
    expect(dropAt(rects, "chat", 20, 50)).toEqual({ target: "board", edge: "left" });
    expect(dropAt(rects, "chat", 100, 95)).toEqual({ target: "board", edge: "bottom" });
    expect(dropAt(rects, "board", 290, 50)).toEqual({ target: "chat", edge: "right" });
    // Over the dragged pane itself, or over no pane: nowhere to drop.
    expect(dropAt(rects, "chat", 250, 50)).toBeNull();
    expect(dropAt(rects, "chat", 500, 50)).toBeNull();
  });

  test("the indicator fills the target's half on the drop's edge, relative to the layout", () => {
    const rect = { left: 110, top: 60, width: 200, height: 100 };
    const origin = { left: 10, top: 50 };
    expect(dropRect(rect, "left", origin)).toEqual({ left: 100, top: 10, width: 100, height: 100 });
    expect(dropRect(rect, "right", origin)).toEqual({ left: 200, top: 10, width: 100, height: 100 });
    expect(dropRect(rect, "top", origin)).toEqual({ left: 100, top: 10, width: 200, height: 50 });
    expect(dropRect(rect, "bottom", origin)).toEqual({ left: 100, top: 60, width: 200, height: 50 });
  });

  test("the indicator says where the pane will go", () => {
    expect(dropLabel("left", "Board")).toBe("Left of Board");
    expect(dropLabel("bottom", "Agents")).toBe("Below Agents");
  });
});
