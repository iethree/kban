import type { MouseEvent as ReactMouseEvent } from "react";
import type { Card, Doc, Op } from "@kban/shared/types";
import { kban } from "./bridge";
import { cardMenu, columnMenu } from "./menu-items";
import { confirmAction, copyText, popupMenu } from "./menus";

/** The runtime knows which provider would start, including project and app defaults. */
export async function startCard(projectId: string, card: Card) {
  const result = await kban.invoke("agents:startCard", projectId, card.id);
  if (result.ok || !result.claimedBy) return result;
  const confirmed = await confirmAction({
    message: `#${card.number} is claimed by ${result.claimedBy}. Start an agent on it anyway?`,
    confirm: "Start Agent",
  });
  return confirmed ? kban.invoke("agents:startCard", projectId, card.id, true) : null;
}

/** Asks before deleting a card. */
export const confirmDeleteCard = (card: Pick<Card, "number" | "title">) =>
  confirmAction({
    message: `Delete #${card.number} “${card.title || "Untitled"}”?`,
    detail: "Its description and comments go too. This can't be undone.",
    confirm: "Delete",
    destructive: true,
  });

export interface BoardMenuContext {
  projectId: string;
  doc: Doc;
  readOnly: boolean;
  dispatch: (op: Op) => void;
  openCard: (id: string) => void;
  /** Shows an agent session in the chat pane. */
  showSession: (sessionId: string) => void;
}

/** Clicks a button the board draws, e.g. a column's "Add card", so it behaves as if the user had. */
function press(root: Element, selector: string) {
  root.querySelector<HTMLElement>(selector)?.click();
}

/** Text fields and links keep the usual text menu (see the main process); cards and columns get theirs. */
export function wantsTextMenu(target: Element) {
  return !!target.closest("input, textarea, [contenteditable=''], [contenteditable='true'], a[href]") || !!window.getSelection()?.toString();
}

/**
 * The context menu for a card or a column on the board or list, found from the element the user
 * right-clicked (board-ui marks them with data-card-id and data-column-id).
 */
export function boardContextMenu(event: ReactMouseEvent, ctx: BoardMenuContext) {
  const target = event.target as Element;
  if (wantsTextMenu(target)) return;
  const cardEl = target.closest<HTMLElement>("[data-card-id]");
  const card = cardEl ? ctx.doc.cards[cardEl.dataset.cardId!] : undefined;
  if (card) cardContextMenu(event, card, ctx);
  else columnContextMenu(event, ctx);
}

/** A card's context menu: open, start an agent, move to another of its board's columns, copy its number, delete. */
export function cardContextMenu(event: ReactMouseEvent, card: Card, ctx: BoardMenuContext) {
  const { doc, dispatch, readOnly } = ctx;
  const column = doc.columns.find((c) => c.cardIds.includes(card.id));
  if (!column) return;
  const editable = !readOnly;
  void popupMenu(
    cardMenu(card, column, doc.columns, {
      open: () => ctx.openCard(card.id),
      ...(editable && {
        startAgent: async () => {
          const result = await startCard(ctx.projectId, card);
          if (!result) return;
          // The card's panel shows why it couldn't start.
          if (result.ok) ctx.showSession(result.session.id);
          else ctx.openCard(card.id);
        },
        move: (columnId: string) => {
          const to = doc.columns.find((c) => c.id === columnId);
          if (to) dispatch({ type: "moveCard", id: card.id, columnId, index: to.cardIds.length });
        },
        delete: async () => {
          if (await confirmDeleteCard(card)) dispatch({ type: "deleteCard", id: card.id });
        },
      }),
      showAgent: () => ctx.openCard(card.id),
      copyNumber: () => copyText(`#${card.number}`),
    }),
    event,
  );
}

/**
 * The context menu for the column the user right-clicked in, if any. With fixedColumns (the
 * unified board's shared columns) it only adds cards and collapses.
 */
export function columnContextMenu(
  event: ReactMouseEvent,
  ctx: Pick<BoardMenuContext, "doc" | "readOnly" | "dispatch"> & { fixedColumns?: boolean },
) {
  const { doc, dispatch, readOnly } = ctx;
  const columnEl = (event.target as Element).closest<HTMLElement>("[data-column-id]");
  const index = doc.columns.findIndex((c) => c.id === columnEl?.dataset.columnId);
  const column = doc.columns[index];
  if (!columnEl || !column) return;
  const collapsed = columnEl.classList.contains("is-collapsed");
  const count = column.cardIds.filter((id) => doc.cards[id]).length;
  void popupMenu(
    columnMenu(collapsed, {
      toggleCollapsed: () => press(columnEl, collapsed ? ".column-expand, .list-toggle" : ".column-collapse, .list-toggle"),
      ...(!readOnly && { addCard: () => press(columnEl, ".add-card, .list-section-add") }),
      ...(!readOnly && !ctx.fixedColumns && {
        moveLeft: index > 0 ? () => dispatch({ type: "moveColumn", id: column.id, index: index - 1 }) : null,
        moveRight: index < doc.columns.length - 1 ? () => dispatch({ type: "moveColumn", id: column.id, index: index + 1 }) : null,
        delete: async () => {
          const ok =
            !count ||
            (await confirmAction({
              message: `Delete “${column.name || "Untitled"}” and its ${count} card${count === 1 ? "" : "s"}?`,
              detail: "This can't be undone.",
              confirm: "Delete",
              destructive: true,
            }));
          if (ok) dispatch({ type: "deleteColumn", id: column.id });
        },
      }),
    }),
    event,
  );
}
