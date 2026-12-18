import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from "react";

/** Spread on the primary control of each row. Other controls keep their native keys. */
export const rovingItem = { "data-roving-item": "", tabIndex: -1 };
const item = "[data-roving-item]:not(:disabled)";
const group = "[data-roving-group]";
const editor = "input, textarea, select";
type Mode = "list" | "horizontal" | "columns" | "tree";

// Context menus opened from the keyboard, so the menu can open at the row, not at the pointer.
const keyboardMenus = new WeakSet<Event>();

/**
 * Opens an element's context menu as a right-click would, so the row's onContextMenu (a card's
 * claim, start, move…, an agent's stop…) works from Shift+F10 or the menu key.
 */
export function openContextMenu(el: HTMLElement) {
  const box = el.getBoundingClientRect();
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: box.left + 8, clientY: box.bottom });
  keyboardMenus.add(event);
  el.dispatchEvent(event);
}

/** Where a context menu opened from the keyboard goes, in client pixels; nothing for a right-click, which opens at the pointer. */
export function keyboardMenuAt(event: Event | { nativeEvent: Event }): { x: number; y: number } | undefined {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  if (!keyboardMenus.has(native) || !(native instanceof MouseEvent)) return;
  return { x: native.clientX, y: native.clientY };
}

// Mark each column or folder with data-roving-group, with its toggle first.
function destination(root: HTMLElement, from: HTMLElement, mode: Mode, key: string) {
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
  const branch = from.closest<HTMLElement>(group);

  if (mode === "columns" && branch && horizontal) {
    const columns = [...root.querySelectorAll(group)];
    const adjacent = columns[columns.indexOf(branch) + step];
    if (!adjacent) return;
    // Each column starts with its toggle, also a landing spot for empty/collapsed columns.
    const rows = [...branch.querySelectorAll(item)];
    const targets = adjacent.querySelectorAll<HTMLElement>(item);
    const row = rows.length === 1 ? 1 : rows.indexOf(from);
    return targets[Math.min(row, targets.length - 1)];
  }

  if (mode === "tree" && horizontal) {
    const expanded = from.getAttribute("aria-expanded");
    if (expanded === (step === 1 ? "false" : "true")) {
      from.click();
      return;
    }
    if (step === 1) return expanded === "true" ? branch?.querySelectorAll<HTMLElement>(item)[1] : undefined;
    const parent = expanded === null ? branch : branch?.parentElement?.closest(group);
    return parent?.querySelector<HTMLElement>(item);
  }

  const rows = [...(mode === "columns" && branch ? branch : root).querySelectorAll<HTMLElement>(item)];
  const index = rows.indexOf(from) + step;
  return mode === "horizontal" ? rows[(index + rows.length) % rows.length] : rows[index];
}

/**
 * One tab stop in DOM order, even as lists stream in, reorder, or collapse.
 * Start at the first item, "last", or a matching selector. Only controls like
 * radio buttons should activate on movement. Other items use native Enter.
 * Shift+F10 or the menu key on an item opens its context menu. With onEscape,
 * Escape anywhere inside (outside text fields) calls it, e.g. to go back.
 */
export function useRovingFocus<T extends HTMLElement = HTMLDivElement>(
  mode: Mode = "list",
  { disabled, initial, activate, onEscape }: { disabled?: boolean; initial?: string; activate?: boolean; onEscape?: () => void } = {},
) {
  const ref = useRef<T>(null);
  const current = useRef<HTMLElement | null>(null);
  const mark = (next: HTMLElement | null) => {
    if (current.current === next) return;
    if (current.current) current.current.tabIndex = -1;
    if (next) next.tabIndex = 0;
    current.current = next;
  };

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const previous = current.current;
    const valid = previous?.matches(item) && root.contains(previous);
    if (valid && (mode !== "horizontal" || !initial || previous === document.activeElement)) return;
    const preferred = initial === "last"
      ? [...root.querySelectorAll<HTMLElement>(item)].at(-1)
      : initial && root.querySelector<HTMLElement>(item + initial);
    mark(preferred || root.querySelector<HTMLElement>(item));
    // A pane can receive focus from the palette before its rows have loaded.
    if (root === document.activeElement) current.current?.focus();
  });

  const onFocus = (e: FocusEvent<T>) => {
    if (e.target.matches(item)) mark(e.target);
  };
  const onKeyDown = (e: KeyboardEvent<T>) => {
    if (disabled || e.defaultPrevented || e.nativeEvent.isComposing) return;
    const from = e.target;
    if (!(from instanceof HTMLElement) || from.isContentEditable || from.matches(editor)) return;
    const root = e.currentTarget;
    const plain = !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey);
    if (e.key === "Escape" && plain && onEscape) {
      e.preventDefault();
      onEscape();
      return;
    }
    const onItem = from.matches(item);
    const menuKey = (e.key === "ContextMenu" && plain) || (e.key === "F10" && e.shiftKey && !(e.altKey || e.ctrlKey || e.metaKey));
    if (menuKey && onItem) {
      e.preventDefault();
      openContextMenu(from);
      return;
    }
    if (!plain) return;
    const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
    const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (!vertical && !horizontal) return;
    if ((vertical && mode === "horizontal") || (horizontal && mode === "list")) return;
    // The container itself took focus (e.g. a chat log just opened): arrows step into its rows.
    const next = onItem ? destination(root, from, mode, e.key) : from === root ? current.current : null;
    if (!onItem && from !== root) return;
    e.preventDefault();
    if (!next || next === from) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (activate) next.click();
  };
  return { ref, onFocus, onKeyDown };
}
