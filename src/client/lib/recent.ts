import { useSyncExternalStore } from "react";
import { toShortId } from "../../shared/ids";

export interface RecentProject {
  id: string;
  title: string;
  /** The project's colour when last visited; missing for entries saved before colours existed. */
  color?: string;
  visitedAt: number;
}

const KEY = "kanban.recent.v1";
const MAX = 500;
/** How many recent projects the home page lists before you search. */
export const SHOWN = 12;
const listeners = new Set<() => void>();
let cache: RecentProject[] | null = null;

function read(): RecentProject[] {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    cache = Array.isArray(parsed) ? parsed : [];
  } catch {
    cache = [];
  }
  return cache!;
}

function write(list: RecentProject[]) {
  cache = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Storage full or disabled; history is a convenience only.
  }
  listeners.forEach((l) => l());
}

export function rememberProject(id: string, title: string, color?: string) {
  const list = read().filter((p) => p.id !== id);
  write([{ id, title, ...(color ? { color } : {}), visitedAt: Date.now() }, ...list].slice(0, MAX));
}

export function forgetProject(id: string) {
  write(read().filter((p) => p.id !== id));
}

/** The projects to list: the most recent few, or every match for a search by title or id. */
export function visibleRecent(list: RecentProject[], query: string): RecentProject[] {
  const q = query.trim().toLowerCase();
  if (!q) return list.slice(0, SHOWN);
  return list.filter((p) => `${p.title} ${p.id} ${toShortId(p.id)}`.toLowerCase().includes(q));
}

export function useRecentProjects(): RecentProject[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      const onStorage = (e: StorageEvent) => {
        if (e.key !== KEY) return;
        cache = null;
        cb();
      };
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(cb);
        window.removeEventListener("storage", onStorage);
      };
    },
    read,
  );
}
