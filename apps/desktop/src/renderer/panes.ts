/** Which panes a project shows side by side: its board, the agent chat, a terminal, the code and its pull requests. */
export type Pane = "board" | "chat" | "terminal" | "code" | "github";
export type Panes = Record<Pane, boolean>;

export const PANES: readonly Pane[] = ["board", "chat", "terminal", "code", "github"];

const KEY = "kban.panes";
/** Where the chat's open state was kept before there were other panes. */
const LEGACY_CHAT_KEY = "kban.chatOpen";

/** Shows or hides a pane. Hiding the last one shows the board, so a project is never blank. */
export function setPane(panes: Panes, pane: Pane, open: boolean): Panes {
  const next = { ...panes, [pane]: open };
  return PANES.some((p) => next[p]) ? next : { ...next, board: true };
}

/** A pane in a split: the narrowest it may be dragged to, and its width until the user drags it. */
export interface PaneSpec {
  id: string;
  min: number;
  width: number;
}

/** Pane widths the user dragged to, by pane id. */
export type PaneWidths = Record<string, number>;

/** The width of the handle between two panes; it draws the line between them. */
export const HANDLE_WIDTH = 1;

/** The pane that takes up the rest of the width: `flex` if it's shown, otherwise the last one. */
export function flexPane(specs: readonly PaneSpec[], flex?: string): string | undefined {
  return specs.some((s) => s.id === flex) ? flex : specs.at(-1)?.id;
}

const widthOf = (spec: PaneSpec, widths: PaneWidths) => Math.max(spec.min, widths[spec.id] ?? spec.width);

/**
 * The split's grid columns, with a handle between each pair of panes. The flexible pane keeps at
 * least its minimum; the others get up to their width, and give way first when the window is narrow.
 */
export function splitColumns(specs: readonly PaneSpec[], widths: PaneWidths, flex?: string): string {
  const grow = flexPane(specs, flex);
  return specs
    .map((spec) => (spec.id === grow ? `minmax(${spec.min}px, 1fr)` : `minmax(0, ${widthOf(spec, widths)}px)`))
    .join(` ${HANDLE_WIDTH}px `);
}

/**
 * The widths after dragging handle `handle` (between panes `handle` and `handle + 1`) by `dx` pixels,
 * from where they were when the drag began, in a split `total` pixels wide. Beside the flexible pane
 * the handle resizes only the other pane; between two others it moves width from one to the other.
 */
export function dragWidths(specs: readonly PaneSpec[], start: PaneWidths, flex: string | undefined, handle: number, dx: number, total: number): PaneWidths {
  const left = specs[handle];
  const right = specs[handle + 1];
  if (!left || !right) return start;
  const grow = flexPane(specs, flex);
  const next = { ...start };
  for (const spec of specs) if (spec.id !== grow) next[spec.id] = widthOf(spec, start);
  if (left.id !== grow && right.id !== grow) {
    const sum = next[left.id]! + next[right.id]!;
    const a = Math.round(Math.min(sum - right.min, Math.max(left.min, next[left.id]! + dx)));
    next[left.id] = a;
    next[right.id] = sum - a;
    return next;
  }
  const fixed = left.id === grow ? right : left;
  const growSpec = specs.find((s) => s.id === grow)!;
  // As wide as it can be with the flexible pane at its minimum and the others as they are.
  const others = specs.reduce((sum, s) => (s.id === grow || s.id === fixed.id ? sum : sum + next[s.id]!), 0);
  const max = Math.max(fixed.min, total - (specs.length - 1) * HANDLE_WIDTH - growSpec.min - others);
  const delta = left.id === grow ? -dx : dx;
  next[fixed.id] = Math.round(Math.min(max, Math.max(fixed.min, next[fixed.id]! + delta)));
  return next;
}

export function loadWidths(storage: Storage, key: string): PaneWidths {
  try {
    const saved = JSON.parse(storage.getItem(key) ?? "null") as unknown;
    if (!saved || typeof saved !== "object") return {};
    return Object.fromEntries(Object.entries(saved).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] > 0));
  } catch {
    return {};
  }
}

export function saveWidths(storage: Storage, key: string, widths: PaneWidths) {
  try {
    storage.setItem(key, JSON.stringify(widths));
  } catch {}
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

/** Panes as the renderer kept them in localStorage, before the main process kept them (see workspace.ts). */
export function loadPanes(storage: Storage): Panes {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? "null") as Partial<Panes> | null;
    if (saved && typeof saved === "object") {
      return setPane({ board: saved.board !== false, chat: saved.chat === true, terminal: saved.terminal === true, code: saved.code === true, github: saved.github === true }, "board", saved.board !== false);
    }
    return { board: true, chat: storage.getItem(LEGACY_CHAT_KEY) !== "0", terminal: false, code: false, github: false };
  } catch {
    return { board: true, chat: true, terminal: false, code: false, github: false };
  }
}

/**
 * Where a project's panes sit: columns from left to right, each a stack of panes from top to bottom.
 * It names every pane, shown or not, so a pane shown again comes back where it was.
 */
export type PaneLayout = Pane[][];

/** Where a pane goes when it's dropped on another: a column of its own beside it, or above or below it in its column. */
export type DropEdge = "left" | "right" | "top" | "bottom";

/** Every pane in a column of its own, in the order of the pane buttons. */
export const DEFAULT_LAYOUT: PaneLayout = PANES.map((pane) => [pane]);

const isPane = (value: unknown): value is Pane => typeof value === "string" && (PANES as readonly string[]).includes(value);

/**
 * A saved layout as one to use. One that isn't a list of lists of panes, or names a pane twice or
 * one there isn't, is the default; a pane it leaves out gets a column of its own at the right.
 */
export function normalizeLayout(saved: unknown): PaneLayout {
  if (!Array.isArray(saved) || !saved.every((column) => Array.isArray(column) && column.every(isPane))) return DEFAULT_LAYOUT;
  const columns = (saved as Pane[][]).filter((column) => column.length > 0).map((column) => [...column]);
  const named = columns.flat();
  if (named.length === 0 || new Set(named).size !== named.length) return DEFAULT_LAYOUT;
  return [...columns, ...PANES.filter((pane) => !named.includes(pane)).map((pane) => [pane])];
}

/** The columns on screen: the layout without the hidden panes, or the columns left empty without them. */
export function visibleColumns(layout: PaneLayout, panes: Panes): Pane[][] {
  return layout.map((column) => column.filter((pane) => panes[pane])).filter((column) => column.length > 0);
}

/**
 * The layout after dropping `pane` on `target`'s `edge`: left or right puts it in a new column beside
 * the target's, top or bottom stacks it above or below the target. A column it leaves empty goes.
 */
export function movePane(layout: PaneLayout, pane: Pane, target: Pane, edge: DropEdge): PaneLayout {
  if (pane === target || !layout.some((column) => column.includes(target))) return layout;
  const columns = layout.map((column) => column.filter((p) => p !== pane)).filter((column) => column.length > 0);
  const col = columns.findIndex((column) => column.includes(target));
  if (edge === "left" || edge === "right") {
    columns.splice(edge === "left" ? col : col + 1, 0, [pane]);
  } else {
    const column = columns[col]!;
    const row = column.indexOf(target);
    column.splice(edge === "top" ? row : row + 1, 0, pane);
  }
  return columns;
}

/** The edge of a pane's `rect` that the point (x, y) is nearest, as a drop there would use. */
export function dropEdge(rect: { left: number; top: number; width: number; height: number }, x: number, y: number): DropEdge {
  const fx = rect.width > 0 ? (x - rect.left) / rect.width : 0.5;
  const fy = rect.height > 0 ? (y - rect.top) / rect.height : 0.5;
  const distances: [DropEdge, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  return distances.reduce((best, next) => (next[1] < best[1] ? next : best))[0];
}

export function loadLayout(storage: Storage, key: string): PaneLayout {
  try {
    return normalizeLayout(JSON.parse(storage.getItem(key) ?? "null"));
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export function saveLayout(storage: Storage, key: string, layout: PaneLayout) {
  try {
    storage.setItem(key, JSON.stringify(layout));
  } catch {}
}

/** The height of the handle between two stacked panes. */
export const ROW_HANDLE = 1;

/**
 * Stacked panes' shares of their column's height, from the weights the user dragged them to
 * (missing ones weigh 1). The shares add up to 1.
 */
export function rowShares(column: readonly string[], weights: PaneWidths): number[] {
  const w = column.map((id) => weights[id] ?? 1);
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

/**
 * The weights after dragging the handle under row `handle` of `column` by `dy` pixels, from the
 * weights when the drag began, in a column `height` pixels tall. Only the two panes beside the
 * handle change, and neither gets shorter than `min` pixels.
 */
export function dragRows(column: readonly string[], start: PaneWidths, handle: number, dy: number, height: number, min: number): PaneWidths {
  const top = column[handle];
  const bottom = column[handle + 1];
  if (!top || !bottom) return start;
  const shares = rowShares(column, start);
  const room = Math.max(1, height - (column.length - 1) * ROW_HANDLE);
  const pair = (shares[handle]! + shares[handle + 1]!) * room;
  const lo = Math.min(min, pair / 2);
  const a = Math.min(pair - lo, Math.max(lo, shares[handle]! * room + dy));
  const next: PaneWidths = {};
  column.forEach((id, i) => (next[id] = shares[i]!));
  next[top] = a / room;
  next[bottom] = (pair - a) / room;
  return { ...start, ...next };
}

type Rect = { left: number; top: number; width: number; height: number };

/**
 * Where dropping `pane` at (x, y) would put it, from the panes' rects as they were when the drag began:
 * the pane under the point and its nearest edge. Null over the pane itself or outside every pane.
 */
export function dropAt(rects: readonly { id: string; rect: Rect }[], pane: string, x: number, y: number): { target: string; edge: DropEdge } | null {
  const hit = rects.find(({ rect }) => x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height);
  return !hit || hit.id === pane ? null : { target: hit.id, edge: dropEdge(hit.rect, x, y) };
}

/** The half of the target's `rect` a drop on `edge` fills, relative to `origin` (the layout's own rect). */
export function dropRect(rect: Rect, edge: DropEdge, origin: { left: number; top: number }): Rect {
  const left = rect.left - origin.left;
  const top = rect.top - origin.top;
  const halfW = rect.width / 2;
  const halfH = rect.height / 2;
  switch (edge) {
    case "left":
      return { left, top, width: halfW, height: rect.height };
    case "right":
      return { left: left + halfW, top, width: halfW, height: rect.height };
    case "top":
      return { left, top, width: rect.width, height: halfH };
    case "bottom":
      return { left, top: top + halfH, width: rect.width, height: halfH };
  }
}

/** What a drop on `target`'s `edge` does, in a few words for the drop indicator. */
export function dropLabel(edge: DropEdge, target: string): string {
  switch (edge) {
    case "left":
      return `Left of ${target}`;
    case "right":
      return `Right of ${target}`;
    case "top":
      return `Above ${target}`;
    case "bottom":
      return `Below ${target}`;
  }
}
