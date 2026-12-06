import type { AddProjectRequest, FolderInfo } from "../ipc/contract";

/** What adding several folders at once does with each one. */
export type FolderPlan =
  | { folder: FolderInfo; action: "link-file" }
  | { folder: FolderInfo; action: "new"; title: string }
  | { folder: FolderInfo; action: "skip"; reason: string };

/**
 * A folder with a .kban file connects to that board, and any other repository gets a new board named
 * after the folder. Folders that aren't repositories, are already in the app, or were picked twice are
 * skipped. (A link to an existing board takes adding the folder on its own.)
 */
export function planFolders(folders: FolderInfo[]): FolderPlan[] {
  const seen = new Set<string>();
  return folders.map((folder): FolderPlan => {
    if (seen.has(folder.path)) return { folder, action: "skip", reason: "Picked twice" };
    seen.add(folder.path);
    if (!folder.isGitRepo) return { folder, action: "skip", reason: "Not a git repository" };
    if (folder.alreadyAdded) return { folder, action: "skip", reason: "Already in the app" };
    return folder.link ? { folder, action: "link-file" } : { folder, action: "new", title: folder.name };
  });
}

/** The request that adds a planned folder, or null for a skipped one. */
export function planRequest(plan: FolderPlan): AddProjectRequest | null {
  if (plan.action === "skip") return null;
  if (plan.action === "new") return { path: plan.folder.path, newTitle: plan.title.trim() || plan.folder.name };
  return { path: plan.folder.path };
}
