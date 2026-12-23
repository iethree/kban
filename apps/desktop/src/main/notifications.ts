import type { Card, Column, Doc } from "@kban/shared/types";
import { doneColumnOf, progressColumnOf, todoColumnOf } from "@kban/shared/workflow";
import type { NotificationSettings } from "../ipc/contract";
import type { StatusNotice } from "../ipc/status";

/** A macOS notification: always names the project (subtitle) and the card or cards it's about. */
export interface SystemNotice {
  /** The setting that turns it on; failures are always shown. */
  kind: keyof NotificationSettings | "failed";
  projectId: string;
  /** Opened on a click: the card, when the notice is about one. */
  cardId: string | null;
  /** Opened on a click instead of the card: the agent session that needs the user. */
  sessionId: string | null;
  title: string;
  /** The project's name. */
  subtitle: string;
  body: string;
}

type CardRef = Pick<Card, "id" | "number" | "title">;

/** "#12 Fix login". */
export const cardLabel = (card: Pick<Card, "number" | "title">) => `#${card.number} ${card.title.trim() || "(untitled)"}`;

/** "#1 A, #2 B and 3 more": the first few cards, then a count of the rest. */
export function cardList(cards: CardRef[], max = 3): string {
  const shown = cards.slice(0, max).map(cardLabel);
  const rest = cards.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/**
 * The columns holding cards still to finish: from the to-do column up to the done column, plus the
 * in-progress column wherever it is. Columns before the to-do one (a backlog) don't count.
 */
export function openColumnIds(columns: readonly Column[]): Set<string> {
  const todo = todoColumnOf(columns);
  const progress = progressColumnOf(columns);
  const done = doneColumnOf(columns);
  const ids = new Set<string>();
  const from = todo ? columns.indexOf(todo) : -1;
  const to = done ? columns.indexOf(done) : -1;
  if (from >= 0 && to > from) for (const c of columns.slice(from, to)) ids.add(c.id);
  else if (todo) ids.add(todo.id);
  if (progress) ids.add(progress.id);
  if (done) ids.delete(done.id);
  return ids;
}

/** What a board looked like, as far as notifications care. */
export interface BoardSnapshot {
  /** Each card's column. */
  columnOf: Map<string, string>;
  /** Cards in the open columns (see openColumnIds). */
  open: number;
}

export function snapshot(doc: Doc): BoardSnapshot {
  const columnOf = new Map<string, string>();
  for (const column of doc.columns) for (const id of column.cardIds) columnOf.set(id, column.id);
  const openIds = openColumnIds(doc.columns);
  const open = doc.columns.filter((c) => openIds.has(c.id)).reduce((n, c) => n + c.cardIds.filter((id) => doc.cards[id]).length, 0);
  return { columnOf, open };
}

export interface BoardChange {
  /** Cards that moved into the in-progress column. */
  started: Card[];
  /** Cards that moved into the done column. */
  finished: Card[];
  /** No open cards are left, and some were before. */
  allFinished: boolean;
}

/**
 * What happened between two versions of a board. Only cards that were on the board before and moved
 * to another column count, so a renamed column, or a card added straight into done, isn't news.
 */
export function boardChange(prev: BoardSnapshot, doc: Doc): BoardChange {
  const done = doneColumnOf(doc.columns);
  const progress = progressColumnOf(doc.columns);
  const next = snapshot(doc);
  const moved = (columnId: string | undefined) =>
    columnId
      ? doc.columns
          .find((c) => c.id === columnId)!
          .cardIds.filter((id) => {
            const before = prev.columnOf.get(id);
            return before !== undefined && before !== columnId && doc.cards[id];
          })
          .map((id) => doc.cards[id]!)
      : [];
  const finished = moved(done?.id);
  const started = progress && progress.id !== done?.id ? moved(progress.id) : [];
  return { started, finished, allFinished: finished.length > 0 && prev.open > 0 && next.open === 0 };
}

export interface BoardNoticesDeps {
  settings: () => NotificationSettings;
  projectTitle: (projectId: string) => string | null;
  notify: (notice: SystemNotice) => void;
}

/**
 * Turns changes to the boards into notifications: cards started, cards finished, and every card
 * finished. Each board's first version is only remembered, so connecting doesn't notify. One board
 * update gives at most one notification per kind, naming every card it's about; when it finishes the
 * last open card, "all finished" (if on) takes the place of "finished", so the user isn't told twice.
 */
export class BoardNotices {
  private boards = new Map<string, { snapshot: BoardSnapshot; finished: CardRef[] }>();

  constructor(private readonly deps: BoardNoticesDeps) {}

  boardChanged(projectId: string, doc: Doc) {
    const board = this.boards.get(projectId);
    const next = snapshot(doc);
    if (!board) {
      this.boards.set(projectId, { snapshot: next, finished: [] });
      return;
    }
    const change = boardChange(board.snapshot, doc);
    board.snapshot = next;
    // Cards finished since the board last had nothing open, for "all finished" to list. A card taken
    // back out of done no longer counts.
    const done = doneColumnOf(doc.columns);
    const inDone = new Set(done?.cardIds ?? []);
    board.finished = [...board.finished.filter((c) => inDone.has(c.id) && !change.finished.some((f) => f.id === c.id)), ...change.finished.map(ref)];
    const allFinished = change.allFinished ? board.finished : null;
    if (next.open === 0) board.finished = [];

    const settings = this.deps.settings();
    const project = this.deps.projectTitle(projectId) ?? doc.title;
    const notice = (kind: SystemNotice["kind"], title: string, cards: CardRef[]): SystemNotice => ({
      kind,
      projectId,
      cardId: cards.length === 1 ? cards[0]!.id : null,
      sessionId: null,
      title,
      subtitle: project,
      body: cardList(cards),
    });
    if (settings.cardStarted && change.started.length) {
      this.deps.notify(notice("cardStarted", change.started.length === 1 ? "Card started" : `${change.started.length} cards started`, change.started));
    }
    if (settings.allFinished && allFinished) {
      this.deps.notify(notice("allFinished", "All cards finished", allFinished));
    } else if (settings.cardFinished && change.finished.length) {
      this.deps.notify(notice("cardFinished", change.finished.length === 1 ? "Card finished" : `${change.finished.length} cards finished`, change.finished));
    }
  }

  /** The project was removed: forget its board, so adding it again starts afresh. */
  forget(projectId: string) {
    this.boards.delete(projectId);
  }
}

const ref = (c: Card): CardRef => ({ id: c.id, number: c.number, title: c.title });

/**
 * A notification for an agent that needs the user, or failed. A card's agent is named by the card
 * (number and title); others, e.g. the supervisor, by their session's title.
 */
export function statusSystemNotice(notice: StatusNotice, project: string | null, card: Pick<Card, "number" | "title"> | null): SystemNotice {
  const title = card ? `${cardLabel(card)} ${notice.event}` : notice.title;
  return {
    kind: notice.kind === "failed" ? "failed" : "question",
    projectId: notice.projectId,
    cardId: notice.cardId,
    sessionId: notice.sessionId,
    title,
    subtitle: project ?? "",
    body: notice.body.slice(0, 200),
  };
}
