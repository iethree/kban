import type { AgentStatus, DesktopProject } from "../ipc/contract";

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

/**
 * What the dot beside a project shows, most urgent first: an agent waiting for the user, a worker
 * that failed, any agent working, or workers' finished work not seen yet. Each has its --state-* colour.
 */
export type ProjectActivity = "needs-you" | "failed" | "running" | "unseen" | null;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

const KEYS = {
  folders: "kban.projectFolders",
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

/** Local sidebar folders contain only project ids. Removing a folder leaves its projects at the top level. */
export interface ProjectFolder {
  id: string;
  name: string;
  projectIds: string[];
}

function isFolders(value: unknown): value is ProjectFolder[] {
  return Array.isArray(value) && value.every((f) =>
    typeof f?.id === "string" && f.id && typeof f.name === "string" && f.name.trim() && isStringArray(f.projectIds)
  );
}

export const loadFolders = (s: Storage) => load(s, KEYS.folders, isFolders, []);
export const saveFolders = (s: Storage, folders: ProjectFolder[]) => save(s, KEYS.folders, folders);

export function moveToFolder(folders: ProjectFolder[], projectId: string, folderId: string | null): ProjectFolder[] {
  return folders.map((folder) => {
    const projectIds = folder.projectIds.filter((id) => id !== projectId);
    if (folder.id === folderId) projectIds.push(projectId);
    return { ...folder, projectIds };
  });
}

/** Keep the current sort within each folder, including the top level and any empty folders. */
export function groupProjects(projects: DesktopProject[], folders: ProjectFolder[]) {
  const membership = new Map<string, ProjectFolder>();
  for (const folder of folders) {
    for (const id of folder.projectIds) membership.set(id, folder);
  }
  const groups = Map.groupBy(projects, (p) => membership.get(p.id) ?? null);
  return [null, ...folders].map((folder) => ({ folder, projects: groups.get(folder) ?? [] }));
}

const RANK: Record<Exclude<ProjectActivity, null>, number> = { unseen: 1, running: 2, failed: 3, "needs-you": 4 };

/**
 * Each project's dot, from its sessions' statuses. Any session waiting for the user shows "needs-you",
 * and any session working shows "running", whatever its role (worker, supervisor, director or chat),
 * even in the open project. A turn under way covers everything an agent does in it: tool calls,
 * subagents (Claude Code holds the turn's result back until background ones finish) and a worker's
 * landing, which runs inside its card_done call. Only workers' finished work counts as news (chats
 * are the user's own, the supervisor's turns the app's bookkeeping): "failed" or "unseen" when one
 * failed or finished, unseen, after the user last looked at the project. The open project never
 * shows those two. A project with no `seen` time counts as seen at `since` (e.g. the first launch
 * with this feature), so old work doesn't light up every project.
 */
export function projectActivity(
  statuses: Iterable<AgentStatus>,
  seen: Record<string, number>,
  since: number,
  openProjectId: string | null,
): Map<string, ProjectActivity> {
  const result = new Map<string, ProjectActivity>();
  const raise = (projectId: string, dot: Exclude<ProjectActivity, null>) => {
    const was = result.get(projectId);
    if (!was || RANK[was] < RANK[dot]) result.set(projectId, dot);
  };
  for (const s of statuses) {
    if (s.state === "needs-you") raise(s.projectId, "needs-you");
    else if (s.state === "running") raise(s.projectId, "running");
    else if (s.role === "worker" && s.unseen && s.projectId !== openProjectId && s.changedAt > (seen[s.projectId] ?? since)) {
      if (s.state === "failed") raise(s.projectId, "failed");
      else if (s.state === "idle") raise(s.projectId, "unseen");
    }
  }
  return result;
}

/** The newest session change in each project, for sorting by recent activity. */
export function lastActivity(statuses: Iterable<AgentStatus>): Map<string, number> {
  const result = new Map<string, number>();
  for (const s of statuses) result.set(s.projectId, Math.max(result.get(s.projectId) ?? 0, s.changedAt));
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
export function filterProjects(projects: readonly DesktopProject[], query: string, folderName = ""): DesktopProject[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...projects];
  return projects.filter((p) => {
    const text = `${p.title} ${p.repoPath} ${folderName}`.toLowerCase();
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

/**
 * The project `step` places after (1) or before (-1) `current` in `ids`, wrapping round. From no
 * project (e.g. the all-projects board), the first or the last.
 */
export function stepProject(ids: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (!ids.length) return null;
  const at = current ? ids.indexOf(current) : -1;
  if (at === -1) return step === 1 ? ids[0]! : ids.at(-1)!;
  return ids[(at + step + ids.length) % ids.length]!;
}
