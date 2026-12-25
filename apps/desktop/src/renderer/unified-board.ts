import { projectColor } from "@kban/shared/colors";
import { COLUMN_ICON_LABEL, columnIcon } from "@kban/shared/column-icons";
import type { Card, Column, Doc, Op } from "@kban/shared/types";
import type { ConnectionState } from "../ipc/contract";

/**
 * The all-projects board: every project's cards on one board with shared columns. The boards stay
 * separate underneath; this file merges them into one Doc that the ordinary board components draw,
 * and routes each edit made on it back to the board the card belongs to.
 */

/** The unified board's columns, in order. "In review" columns fold into "In progress". */
export const UNIFIED_ROLES = ["backlog", "todo", "in-progress", "done", "cancelled"] as const;
export type UnifiedRole = (typeof UNIFIED_ROLES)[number];

const ROLE_PREFIX = "role:";
export const roleColumnId = (role: UnifiedRole) => `${ROLE_PREFIX}${role}`;
const roleFromColumnId = (id: string): UnifiedRole | null => {
  const role = id.startsWith(ROLE_PREFIX) ? id.slice(ROLE_PREFIX.length) : "";
  return (UNIFIED_ROLES as readonly string[]).includes(role) ? (role as UnifiedRole) : null;
};

/** Which shared column a board's column belongs in, from its icon (picked, from its name, or guessed). */
export function roleOf(column: Column): UnifiedRole {
  const icon = columnIcon(column);
  return icon === "in-review" ? "in-progress" : icon;
}

/** Card ids on the unified board name their project too, as ids are only unique within a board. */
export const unifiedCardId = (projectId: string, cardId: string) => `${projectId}:${cardId}`;

/** The project and card a unified card id stands for; project ids never contain ":". */
export function splitCardId(id: string): { projectId: string; cardId: string } | null {
  const at = id.indexOf(":");
  return at > 0 ? { projectId: id.slice(0, at), cardId: id.slice(at + 1) } : null;
}

/** One project's board, as the unified board reads it. */
export interface BoardSource {
  projectId: string;
  /** The project's name in the app, used until its board has loaded. */
  title: string;
  state: ConnectionState;
}

/** What a card on the unified board shows about the project it's from. */
export interface CardProject {
  projectId: string;
  title: string;
  color: string;
  labelColors: Record<string, string> | undefined;
}

export interface UnifiedBoard {
  doc: Doc;
  /** Each unified card id's project, for the project chip and label colours. */
  projects: ReadonlyMap<string, CardProject>;
}

// The same board card always gets the same unified copy, so memoized cards don't redraw.
const copies = new WeakMap<Card, Card>();
function copyOf(projectId: string, card: Card): Card {
  let copy = copies.get(card);
  if (!copy) {
    copy = { ...card, id: unifiedCardId(projectId, card.id) };
    copies.set(card, copy);
  }
  return copy;
}

/** Whether a board's cards show on the unified board: it has loaded (or loaded before going offline) and is set up. */
const hasCards = (source: BoardSource): source is BoardSource & { state: { doc: Doc } } => !!source.state.doc?.initialized;

/**
 * Every board's cards on one board. Within a column, cards keep their own board's order and are
 * grouped by project, in the order `sources` lists them, then by column on that board.
 */
export function mergeBoards(sources: readonly BoardSource[]): UnifiedBoard {
  const lists = new Map<UnifiedRole, string[]>(UNIFIED_ROLES.map((r) => [r, []]));
  const cards: Record<string, Card> = {};
  const projects = new Map<string, CardProject>();
  for (const source of sources) {
    if (!hasCards(source)) continue;
    const { doc } = source.state;
    const project: CardProject = {
      projectId: source.projectId,
      title: doc.title || source.title,
      color: projectColor(doc),
      labelColors: doc.labelColors,
    };
    for (const column of doc.columns) {
      const list = lists.get(roleOf(column))!;
      for (const id of column.cardIds) {
        const card = doc.cards[id];
        if (!card) continue;
        const copy = copyOf(source.projectId, card);
        cards[copy.id] = copy;
        list.push(copy.id);
        projects.set(copy.id, project);
      }
    }
  }
  const doc: Doc = {
    initialized: true,
    title: "All projects",
    description: "",
    color: "",
    columns: UNIFIED_ROLES.map((role) => ({ id: roleColumnId(role), name: COLUMN_ICON_LABEL[role], icon: role, cardIds: lists.get(role)! })),
    cards,
    documentIds: [],
    documents: {},
    nextCardNumber: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return { doc, projects };
}

/** Where an edit made on the unified board goes: an op for one project's board, or why it can't be made. */
export type Routed = { ok: true; projectId: string; op: Op } | { ok: false; error: string };

export interface RouteContext {
  board: UnifiedBoard;
  sources: ReadonlyMap<string, BoardSource>;
  /** The project new cards are added to, or null when none is picked. */
  newCardProject: string | null;
}

const projectName = (source: BoardSource) => source.state.doc?.title || source.title;

/** The board a project's edits go to, or why they can't go there now. */
function writableDoc(source: BoardSource | undefined): { doc: Doc } | { error: string } {
  if (!source) return { error: "That project isn't in the app any more." };
  const name = projectName(source);
  if (source.state.status === "locked") return { error: `${name} needs a key. Open the project to enter one.` };
  if (source.state.readOnly) return { error: `${name} is read-only here: this Mac has no key for it.` };
  if (!source.state.doc?.initialized) return { error: `${name} hasn't loaded yet.` };
  return { doc: source.state.doc };
}

/**
 * Turns an edit to a card on the unified board into the same edit on the card's own board.
 * Columns are shared by every board, so column edits are refused; returns null for ops the
 * unified board never sends.
 */
export function routeOp(op: Op, ctx: RouteContext): Routed | null {
  switch (op.type) {
    case "moveCard":
      return routeMove(op, ctx);
    case "addCard":
      return routeAdd(op, ctx);
    case "updateCard":
    case "deleteCard":
    case "claimCard":
    case "setCardRun":
    case "appendToCard":
    case "addComment":
    case "readComments":
    case "deleteComment": {
      const at = splitCardId(op.id);
      if (!at) return null;
      const target = writableDoc(ctx.sources.get(at.projectId));
      if ("error" in target) return { ok: false, error: target.error };
      return { ok: true, projectId: at.projectId, op: { ...op, id: at.cardId } };
    }
    case "addColumn":
    case "renameColumn":
    case "moveColumn":
    case "deleteColumn":
    case "setColumnIcon":
      return { ok: false, error: "Every project shares these columns. Open a project to change its own." };
    default:
      return null;
  }
}

function routeAdd(op: Extract<Op, { type: "addCard" }>, ctx: RouteContext): Routed | null {
  const role = roleFromColumnId(op.columnId);
  if (!role) return null;
  if (!ctx.newCardProject) return { ok: false, error: "Pick a project for new cards first." };
  const source = ctx.sources.get(ctx.newCardProject);
  const target = writableDoc(source);
  if ("error" in target) return { ok: false, error: target.error };
  const column = target.doc.columns.find((c) => roleOf(c) === role);
  if (!column) return { ok: false, error: `${projectName(source!)} has no ${COLUMN_ICON_LABEL[role]} column.` };
  const { index: _index, ...rest } = op;
  // Added at the end of the board's column, as the unified column ends with it (or with a later project).
  return { ok: true, projectId: ctx.newCardProject, op: { ...rest, columnId: column.id } };
}

/**
 * A card dragged (or moved from the keyboard) on the unified board goes to its board's column for
 * the new shared column: the one it's in, if that column already belongs there, else the board's
 * first one that does. Its place there comes from the cards of the same board column next to where
 * it was dropped.
 */
function routeMove(op: Extract<Op, { type: "moveCard" }>, ctx: RouteContext): Routed | null {
  const role = roleFromColumnId(op.columnId);
  const at = splitCardId(op.id);
  if (!role || !at) return null;
  const source = ctx.sources.get(at.projectId);
  const target = writableDoc(source);
  if ("error" in target) return { ok: false, error: target.error };
  const { doc } = target;
  const from = doc.columns.find((c) => c.cardIds.includes(at.cardId));
  if (!from || !doc.cards[at.cardId]) return { ok: false, error: "That card isn't on its board any more." };
  const to = roleOf(from) === role ? from : doc.columns.find((c) => roleOf(c) === role);
  if (!to) return { ok: false, error: `${projectName(source!)} has no ${COLUMN_ICON_LABEL[role]} column.` };

  // The reducer inserts into the column without the card in it, as the unified list below is too.
  const real = to.cardIds.filter((id) => id !== at.cardId);
  const merged = (ctx.board.doc.columns.find((c) => c.id === op.columnId)?.cardIds ?? []).filter((id) => id !== op.id);
  const indexIn = (id: string) => {
    const other = splitCardId(id);
    return other?.projectId === at.projectId ? real.indexOf(other.cardId) : -1;
  };
  const drop = Math.max(0, Math.min(op.index, merged.length));
  let index = real.length;
  const before = merged.slice(0, drop).findLast((id) => indexIn(id) >= 0);
  if (before) index = indexIn(before) + 1;
  else {
    const after = merged.slice(drop).find((id) => indexIn(id) >= 0);
    if (after) index = indexIn(after);
  }
  return { ok: true, projectId: at.projectId, op: { type: "moveCard", id: at.cardId, columnId: to.id, index } };
}

/** Boards that aren't fully there, for the line above the unified board. */
export interface BoardNotices {
  loading: string[];
  offline: string[];
  locked: string[];
  readOnly: string[];
  empty: string[];
}

export function boardNotices(sources: readonly BoardSource[]): BoardNotices {
  const notices: BoardNotices = { loading: [], offline: [], locked: [], readOnly: [], empty: [] };
  for (const source of sources) {
    const { status, doc, readOnly } = source.state;
    const name = projectName(source);
    if (status === "locked") notices.locked.push(name);
    else if (status === "offline") notices.offline.push(name);
    else if (!doc) notices.loading.push(name);
    else if (!doc.initialized) notices.empty.push(name);
    if (readOnly && status !== "locked") notices.readOnly.push(name);
  }
  return notices;
}

/** The projects new cards can go to: boards that have loaded and that this Mac may edit. */
export const writableProjects = (sources: readonly BoardSource[]) =>
  sources.filter((s) => s.state.doc?.initialized && !s.state.readOnly && s.state.status !== "locked").map((s) => s.projectId);
