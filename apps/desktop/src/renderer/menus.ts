import type { MouseEvent as ReactMouseEvent } from "react";
import type { ConfirmRequest } from "../ipc/contract";
import { kban } from "./bridge";
import { nativeMenu, type MenuEntries } from "./menu-items";

/** Shows a native context menu at the pointer and runs the action the user picks. */
export async function popupMenu(entries: MenuEntries, event?: ReactMouseEvent | MouseEvent) {
  event?.preventDefault();
  event?.stopPropagation();
  const { items, actions } = nativeMenu(entries);
  if (!items.length) return;
  const picked = await kban.invoke("app:contextMenu", items);
  if (picked) actions.get(picked)?.();
}

/** Asks the user to confirm in a native sheet on the window. */
export const confirmAction = (request: ConfirmRequest) => kban.invoke("app:confirm", request);

export const copyText = (text: string) => void navigator.clipboard.writeText(text).catch(() => {});
