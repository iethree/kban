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
