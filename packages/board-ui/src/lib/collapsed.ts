import { useCallback, useState } from "react";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The ids saved under `key`, or none if nothing (or something unreadable) is saved. */
export function loadCollapsed(store: Store | undefined, key: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** `prev` with `id` opened (`open` true), closed (false) or flipped (undefined); `prev` itself if nothing changed. */
export function toggleCollapsed(prev: Set<string>, id: string, open?: boolean): Set<string> {
  const shouldOpen = open ?? prev.has(id);
  if (shouldOpen === !prev.has(id)) return prev;
  const next = new Set(prev);
  if (shouldOpen) next.delete(id);
  else next.add(id);
  return next;
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * A set of collapsed ids (columns, list sections) remembered under `key` in
 * this browser's localStorage, so it's per device and per person rather than
 * shared on the board.
 */
export function useCollapsed(key: string) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsed(storage(), key));
  const toggle = useCallback(
    (id: string, open?: boolean) => {
      setCollapsed((prev) => {
        const next = toggleCollapsed(prev, id, open);
        if (next !== prev) {
          try {
            storage()?.setItem(key, JSON.stringify([...next]));
          } catch {}
        }
        return next;
      });
    },
    [key],
  );
  return [collapsed, toggle] as const;
}
