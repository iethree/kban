import type { MainApi } from "../ipc/contract";
import { ARCHIVE_DAYS, type CleanUpResult, type WorktreeView, type WorktreesApi } from "../ipc/worktrees";
import type { CardWorkers } from "./agents/workers";

type Handle = <C extends keyof WorktreesApi>(
  channel: C,
  fn: (...args: Parameters<MainApi[C]>) => ReturnType<MainApi[C]> | Promise<ReturnType<MainApi[C]>>,
) => void;

/** The words of the dialog that confirms deleting a worktree holding work that hasn't landed. */
export function deleteDialog(view: WorktreeView): { message: string; detail: string } {
  const what = view.card ? `#${view.card.number}${view.card.title ? ` ${view.card.title}` : ""}` : view.path;
  if (view.kind === "folder") {
    return {
      message: `Move the folder ${view.path} to the Trash?`,
      detail: "Git doesn't know it as a worktree any more, so the files in it can't be archived. You can get them back from the Trash.",
    };
  }
  const held = [
    view.commits ? `${view.commits} commit${view.commits === 1 ? "" : "s"} that ${view.commits === 1 ? "hasn't" : "haven't"} landed` : "",
    view.dirty ? "uncommitted changes" : "",
  ].filter(Boolean);
  const branch = view.kind === "card" && view.branch ? ` and its branch ${view.branch}` : "";
  return {
    message: `Delete the worktree for ${what}?`,
    detail: [
      held.length ? `It has ${held.join(" and ")}.` : "",
      `The worktree${branch} will be deleted.`,
      held.length
        ? `The work is kept under refs/kban/archive/ for ${ARCHIVE_DAYS} days${view.dirty ? " (uncommitted changes are committed there first)" : ""}. To get it back, run git branch <name> <archive ref> in the repository.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * The worktrees list's calls (see ipc/worktrees.ts). `confirm` shows the native dialog; `trash`
 * moves a folder to the Trash.
 */
export function registerWorktrees(deps: {
  handle: Handle;
  workers: CardWorkers;
  projectIds: () => string[];
  confirm: (words: { message: string; detail: string }) => Promise<boolean>;
  trash: (path: string) => Promise<void>;
}) {
  const { handle, workers } = deps;
  const ids = (projectId: string | null) => (projectId ? [projectId] : deps.projectIds());
  handle("worktrees:list", (projectId) => Promise.all(ids(projectId).map((id) => workers.worktrees(id))));
  handle("worktrees:cleanUp", async (projectId, only) => {
    const result: CleanUpResult = { removed: [], kept: [] };
    for (const id of ids(projectId)) {
      try {
        const r = await workers.cleanUp(id, only);
        result.removed.push(...r.removed);
        result.kept.push(...r.kept);
      } catch (err) {
        console.warn(`kban: cleaning up worktrees for ${id} failed:`, err);
      }
    }
    return result;
  });
  handle("worktrees:delete", (projectId, id) =>
    workers.deleteWorktree(projectId, id, (view) => deps.confirm(deleteDialog(view)), deps.trash),
  );
}
