import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from "react";

/** Spread on the primary control of each row. Other controls keep their native keys. */
export const rovingItem = { "data-roving-item": "", tabIndex: -1 };
const item = "[data-roving-item]:not(:disabled)";
const group = "[data-roving-group]";
type Mode = "list" | "horizontal" | "columns" | "tree";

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
 */
export function useRovingFocus<T extends HTMLElement = HTMLDivElement>(
  mode: Mode = "list",
  { disabled, initial, activate }: { disabled?: boolean; initial?: string; activate?: boolean } = {},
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
    if (disabled || e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const from = e.target;
    if (!(from instanceof HTMLElement) || !from.matches(item) || from.isContentEditable || from.matches("input, textarea, select")) return;
    const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
    const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (!vertical && !horizontal) return;
    if ((vertical && mode === "horizontal") || (horizontal && mode === "list")) return;
    e.preventDefault();
    const next = destination(e.currentTarget, from, mode, e.key);
    if (!next || next === from) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (activate) next.click();
  };
  return { ref, onFocus, onKeyDown };
}
