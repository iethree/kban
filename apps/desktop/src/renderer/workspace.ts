import { useEffect } from "react";
import type { DesktopProject, Workspace } from "../ipc/contract";
import { kban } from "./bridge";

/**
 * What the main window had open when the app last ran (its project and panes), kept by the main
 * process. Loaded once at startup; changes are sent back as they happen.
 */
let loaded: Promise<Workspace> | null = null;
let current: Workspace = { projectId: null, overview: false, panes: null };

export function loadWorkspace(): Promise<Workspace> {
  loaded ??= kban.invoke("app:workspace").then(
    (workspace) => (current = workspace),
    () => current,
  );
  return loaded;
}

/** The workspace as last loaded or saved. Read it after loadWorkspace() has resolved. */
export function savedWorkspace(): Workspace {
  return current;
}

export function saveWorkspace(patch: Partial<Workspace>) {
  current = { ...current, ...patch };
  void kban.invoke("app:setWorkspace", patch).catch(() => {});
}

/**
 * Opens the all-projects board again if it was showing when the app last ran, and remembers the
 * project and board shown from then on. Nothing is saved until the projects have loaded, so the
 * empty state before then doesn't overwrite what was open.
 */
export function useRestoreWorkspace(projects: DesktopProject[] | null, selected: string | null, overview: boolean, setOverview: (open: boolean) => void) {
  useEffect(() => {
    void loadWorkspace().then((workspace) => {
      if (workspace.overview) setOverview(true);
    });
  }, [setOverview]);
  const ready = projects !== null;
  useEffect(() => {
    if (ready) saveWorkspace({ projectId: selected, overview });
  }, [ready, selected, overview]);
}
