/**
 * The worktrees list's part of the IPC contract (see contract.ts): the worktrees and branches the
 * app made for cards, per project, and cleaning them up. Cleaning up never loses work that hasn't
 * landed; deleting one that holds such work is a separate, confirmed action that keeps the work
 * under refs/kban/archive/ for ARCHIVE_DAYS days.
 */

/** How long work kept by deleting a worktree stays under refs/kban/archive/. */
export const ARCHIVE_DAYS = 30;

export interface WorktreeView {
  /** Names it to `worktrees:cleanUp` and `worktrees:delete`: "branch:<name>" or "path:<path>". */
  id: string;
  /**
   * "card": a card's branch, with its worktree if checked out; "stray": a git worktree in the app's
   * folder on no card branch; "folder": a folder there that git doesn't know.
   */
  kind: "card" | "stray" | "folder";
  path: string;
  /** The worktree's folder exists (false when only the branch is left). */
  onDisk: boolean;
  branch: string | null;
  /** Where its work lands, when the app made it. */
  target: string | null;
  /** The card it's for: open (not done), done, deleted from the board, or unknown (board not loaded). */
  card: { number: number; id: string | null; title: string | null; state: "open" | "done" | "deleted" | "unknown" } | null;
  /** Commits no other branch has. */
  commits: number;
  /** Uncommitted changes (for a folder: any files at all). */
  dirty: boolean;
  /** A worker is running in it, or starting on its card. */
  inUse: boolean;
  /** From the app's records; null for ones it didn't make or made before it kept them. */
  createdAt: number | null;
  lastUsedAt: number | null;
  landedAt: number | null;
  /** Clean up removes it: nothing would be lost and no worker uses it. */
  removable: boolean;
  /** Why clean up leaves it, when it does. */
  keptBecause: string | null;
  /** It holds work that hasn't landed, and `worktrees:delete` may delete it (archiving the work). */
  deletable: boolean;
}

/** Work kept when a worktree was deleted. */
export interface ArchivedWork {
  ref: string;
  name: string;
  at: number;
}

export interface ProjectWorktrees {
  projectId: string;
  title: string;
  repoPath: string;
  worktrees: WorktreeView[];
  archived: ArchivedWork[];
  /** Listing failed, e.g. the repository has moved. */
  error?: string;
}

export interface CleanUpResult {
  /** The ids removed. */
  removed: string[];
  /** The ids left, each with why. */
  kept: { id: string; reason: string }[];
}

export type DeleteWorktreeResult =
  | { ok: true; archivedAs: string | null }
  | { ok: false; cancelled: true }
  | { ok: false; error: string };

export interface WorktreesApi {
  /** The project's worktrees, or every project's when `projectId` is null. */
  "worktrees:list": (projectId: string | null) => ProjectWorktrees[];
  /**
   * Removes the given worktrees (all of the project's when `ids` is null; every project's when
   * `projectId` is null too) when nothing would be lost; the rest stay, with why.
   */
  "worktrees:cleanUp": (projectId: string | null, ids: string[] | null) => CleanUpResult;
  /** Deletes one worktree even with work that hasn't landed, after the user confirms; the work is archived. */
  "worktrees:delete": (projectId: string, id: string) => DeleteWorktreeResult;
}

export const WORKTREES_CHANNELS = ["worktrees:list", "worktrees:cleanUp", "worktrees:delete"] as const satisfies readonly (keyof WorktreesApi)[];
