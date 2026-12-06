import type { DesktopProject, SessionRecord } from "../ipc/contract";

/**
 * The project sidebar's state that isn't the projects themselves: how they're sorted, the order the
 * user dragged them into, whether the sidebar is collapsed, and when each project was last looked at.
 * All of it is kept in localStorage.
 */

/** "manual" is the order the user dragged the projects into; new projects go at the end. */
export type ProjectSort = "manual" | "name" | "activity";

export const SORTS: readonly { id: ProjectSort; label: string }[] = [
  { id: "manual", label: "Manual" },
  { id: "name", label: "Name" },
  { id: "activity", label: "Recent activity" },
];

/** What the dot beside a project shows: agents working (green), or finished work not seen yet (blue). */
export type ProjectActivity = "live" | "unseen" | null;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

const KEYS = {
  sort: "kban.projectSort",
  order: "kban.projectOrder",
  collapsed: "kban.sidebarCollapsed",
  seen: "kban.projectSeen",
};

function load<T>(storage: Storage, key: string, check: (value: unknown) => value is T, fallback: T): T {
  try {
    const value = JSON.parse(storage.getItem(key) ?? "null") as unknown;
    return check(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function save(storage: Storage, key: string, value: unknown) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {}
}

const isSort = (v: unknown): v is ProjectSort => SORTS.some((s) => s.id === v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
const isSeen = (v: unknown): v is Record<string, number> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "number" && Number.isFinite(x));

export const loadSort = (s: Storage) => load(s, KEYS.sort, isSort, "manual");
export const saveSort = (s: Storage, sort: ProjectSort) => save(s, KEYS.sort, sort);
export const loadOrder = (s: Storage) => load(s, KEYS.order, isStringArray, []);
export const saveOrder = (s: Storage, order: string[]) => save(s, KEYS.order, order);
export const loadCollapsed = (s: Storage) => load(s, KEYS.collapsed, isBoolean, false);
export const saveCollapsed = (s: Storage, collapsed: boolean) => save(s, KEYS.collapsed, collapsed);
export const loadSeen = (s: Storage) => load(s, KEYS.seen, isSeen, {});
export const saveSeen = (s: Storage, seen: Record<string, number>) => save(s, KEYS.seen, seen);

/** Sessions that count as a project's workers. */
const isWorker = (s: SessionRecord) => s.role === "worker";
/** A session that's working, or waiting on the user mid-task. */
const isLive = (s: SessionRecord) => s.state === "running" || s.state === "needs-you";

/**
 * Each project's dot. Green while any of its workers is live; otherwise blue when a worker finished
 * after the user last looked at the project. The project the user has open never shows blue.
 * A project with no `seen` time counts as seen at `since` (e.g. the first launch with this feature),
 * so old work doesn't light up every project.
 */
export function projectActivity(
  sessions: Iterable<SessionRecord>,
  seen: Record<string, number>,
  since: number,
  openProjectId: string | null,
): Map<string, ProjectActivity> {
  const result = new Map<string, ProjectActivity>();
  for (const s of sessions) {
    if (!isWorker(s)) continue;
    if (isLive(s)) {
      result.set(s.projectId, "live");
      continue;
    }
    if (s.state !== "idle" || s.projectId === openProjectId || result.get(s.projectId) === "live") continue;
    if (s.updatedAt > (seen[s.projectId] ?? since)) result.set(s.projectId, "unseen");
  }
  return result;
}

/** The newest session change in each project, for sorting by recent activity. */
export function lastActivity(sessions: Iterable<SessionRecord>): Map<string, number> {
  const result = new Map<string, number>();
  for (const s of sessions) result.set(s.projectId, Math.max(result.get(s.projectId) ?? 0, s.updatedAt));
  return result;
}

/**
 * The projects in the sidebar's order. Manual follows `order`, with projects it doesn't mention after
 * the rest in the app's order. Name sorts by title; activity puts the most recently active first.
 */
export function sortProjects(projects: readonly DesktopProject[], sort: ProjectSort, order: readonly string[], activity: ReadonlyMap<string, number>): DesktopProject[] {
  const byName = (a: DesktopProject, b: DesktopProject) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
  if (sort === "name") return [...projects].sort(byName);
  if (sort === "activity") return [...projects].sort((a, b) => (activity.get(b.id) ?? 0) - (activity.get(a.id) ?? 0) || byName(a, b));
  const rank = new Map(order.map((id, i) => [id, i]));
  return projects
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (rank.get(a.p.id) ?? order.length + a.i) - (rank.get(b.p.id) ?? order.length + b.i))
    .map(({ p }) => p);
}

/**
 * The project to show once the list loads or changes: the one shown now if it's still there; with
 * nothing shown yet, the one open when the app last ran; otherwise the first.
 */
export function pickProject(projects: readonly DesktopProject[], current: string | null, remembered: string | null): string | null {
  const has = (id: string | null) => !!id && projects.some((p) => p.id === id);
  if (has(current)) return current;
  if (current === null && has(remembered)) return remembered;
  return projects[0]?.id ?? null;
}

/** Projects whose title or folder contains every word of `query`, ignoring case. */
export function filterProjects(projects: readonly DesktopProject[], query: string): DesktopProject[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...projects];
  return projects.filter((p) => {
    const text = `${p.title} ${p.repoPath}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/**
 * The manual order after moving `id` to sit just before `before` (or last, with null). `ids` is the
 * order on screen, so dragging in a sorted list keeps what the user sees and makes it the manual order.
 */
export function moveProject(ids: readonly string[], id: string, before: string | null): string[] {
  if (id === before) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const at = before === null ? -1 : rest.indexOf(before);
  if (at < 0) return [...rest, id];
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/**
 * The manual order after moving `id` one place up (-1) or down (1) among the projects on screen,
 * which may be fewer than `ids` while a filter is on.
 */
export function shiftProject(ids: readonly string[], visible: readonly string[], id: string, by: -1 | 1): string[] {
  const neighbour = visible[visible.indexOf(id) + by];
  if (!visible.includes(id) || !neighbour) return [...ids];
  if (by < 0) return moveProject(ids, id, neighbour);
  return moveProject(ids, id, ids[ids.indexOf(neighbour) + 1] ?? null);
}

/** One or two letters for a project in the collapsed sidebar: "kban" is "K", "Web docs" is "WD". */
export function monogram(title: string): string {
  const words = title.split(/[\s_\-./]+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  const letters = words.slice(0, 2).map((w) => [...w.replace(/^[^\p{L}\p{N}]+/u, "")][0] ?? "");
  return letters.join("").toUpperCase() || "?";
}
