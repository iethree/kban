import type { AgentStatus, ContextMenuItem, SessionRecord } from "../ipc/contract";
import type { Card, Column } from "@kban/shared/types";

/** A context menu item as the renderer writes it: picking it runs `action`. Falsy entries are left out. */
export type MenuEntry =
  | { label: string; action?: () => void; enabled?: boolean; checked?: boolean; submenu?: MenuEntries }
  | "separator";
export type MenuEntries = (MenuEntry | false | null | undefined)[];

/**
 * The menu for the main process (labels and ids), and the action for each id. Separators at either
 * end or next to each other are dropped.
 */
export function nativeMenu(entries: MenuEntries): { items: ContextMenuItem[]; actions: Map<string, () => void> } {
  const actions = new Map<string, () => void>();
  const convert = (list: MenuEntries): ContextMenuItem[] => {
    const out: ContextMenuItem[] = [];
    for (const entry of list) {
      if (!entry) continue;
      if (entry === "separator") {
        if (out.length && !("type" in out.at(-1)!)) out.push({ type: "separator" });
        continue;
      }
      const item: ContextMenuItem = { label: entry.label };
      if (entry.enabled === false) item.enabled = false;
      if (entry.checked !== undefined) item.checked = entry.checked;
      if (entry.submenu) item.submenu = convert(entry.submenu);
      else if (entry.action) {
        const id = String(actions.size + 1);
        actions.set(id, entry.action);
        item.id = id;
      }
      out.push(item);
    }
    if (out.length && "type" in out.at(-1)!) out.pop();
    return out;
  };
  return { items: convert(entries), actions };
}

export interface CardMenuActions {
  open: () => void;
  /** Starts a worker on the card; absent where agents can't start (a read-only board). */
  startAgent?: () => void;
  /** Shows the card's agent session. */
  showAgent?: () => void;
  /** Absent on a read-only board, as is delete. */
  move?: (columnId: string) => void;
  copyNumber: () => void;
  delete?: () => void;
}

/** A card's context menu. */
export function cardMenu(card: Card, column: Column, columns: Column[], actions: CardMenuActions): MenuEntries {
  return [
    { label: "Open Card", action: actions.open },
    card.run && actions.showAgent && { label: "Show Agent Session", action: actions.showAgent },
    !card.run && actions.startAgent && { label: "Start Agent", action: actions.startAgent },
    "separator",
    actions.move && {
      label: "Move To",
      submenu: columns.map((c) => ({ label: c.name || "Untitled", checked: c.id === column.id, enabled: c.id !== column.id, action: () => actions.move!(c.id) })),
    },
    { label: `Copy Card Number (#${card.number})`, action: actions.copyNumber },
    "separator",
    actions.delete && { label: "Delete Card…", action: actions.delete },
  ];
}

export interface ColumnMenuActions {
  addCard?: () => void;
  toggleCollapsed: () => void;
  /** Null lists the item disabled (the column is already at that end); undefined leaves it out. */
  moveLeft?: (() => void) | null;
  moveRight?: (() => void) | null;
  delete?: () => void;
}

/** A column's context menu. Actions left out (e.g. on a read-only board) aren't listed. */
export function columnMenu(collapsed: boolean, actions: ColumnMenuActions): MenuEntries {
  return [
    actions.addCard && { label: "Add Card", action: actions.addCard },
    { label: collapsed ? "Expand Column" : "Collapse Column", action: actions.toggleCollapsed },
    "separator",
    actions.moveLeft !== undefined && { label: "Move Left", enabled: !!actions.moveLeft, action: actions.moveLeft ?? undefined },
    actions.moveRight !== undefined && { label: "Move Right", enabled: !!actions.moveRight, action: actions.moveRight ?? undefined },
    "separator",
    actions.delete && { label: "Delete Column…", action: actions.delete },
  ];
}

export interface ProjectMenuActions {
  open: () => void;
  openInVSCode: () => void;
  reveal: () => void;
  openOnWeb: () => void;
  copyPath: () => void;
  remove: () => void;
}

/** A project's context menu, in the sidebar. */
export function projectMenu(actions: ProjectMenuActions, folderMenu: MenuEntries): MenuEntries {
  return [
    { label: "Open", action: actions.open },
    "separator",
    { label: "Open in VS Code", action: actions.openInVSCode },
    { label: "Open in Finder", action: actions.reveal },
    { label: "Open on the Web", action: actions.openOnWeb },
    { label: "Copy Path", action: actions.copyPath },
    "separator",
    { label: "Move to Folder", submenu: folderMenu },
    { label: "Remove from kban…", action: actions.remove },
  ];
}

export interface SessionMenuActions {
  open: () => void;
  interrupt: () => void;
  stop: () => void;
  copyId: () => void;
}

/** A session's context menu, in the agents pane. Stop is there while its process runs. */
export function sessionMenu(session: SessionRecord, status: AgentStatus | undefined, actions: SessionMenuActions): MenuEntries {
  const live = !!status?.live;
  return [
    { label: "Open", action: actions.open },
    "separator",
    live && status?.state === "running" && { label: "Interrupt", action: actions.interrupt },
    live && { label: session.role === "supervisor" ? "Stop Supervisor…" : "Stop Agent…", action: actions.stop },
    "separator",
    { label: "Copy Session ID", action: actions.copyId },
  ];
}
