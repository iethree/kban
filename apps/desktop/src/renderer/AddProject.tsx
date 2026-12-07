import { useState } from "react";
import { Modal } from "@kban/board-ui/ui";
import type { AddProjectRequest, DesktopProject, FolderInfo } from "../ipc/contract";
import { planFolders, planRequest } from "./add-projects";
import { kban } from "./bridge";

type Mode = "link-file" | "new" | "existing";

/**
 * Adds the folder the user picked. A folder with a .kban file connects to that board; otherwise the
 * user creates a board or pastes the link of an existing one.
 */
export function AddProjectDialog({
  folder,
  onClose,
  onAdded,
}: {
  folder: FolderInfo;
  onClose: () => void;
  onAdded: (project: DesktopProject, keyInHistory: boolean) => void;
}) {
  const problem = !folder.isGitRepo
    ? `${folder.name} isn't a git repository. Each project is one local repository.`
    : folder.alreadyAdded
      ? `${folder.name} is already in the app.`
      : null;
  const [mode, setMode] = useState<Mode>(folder.link ? "link-file" : "new");
  const [title, setTitle] = useState(folder.name);
  const [projectUrl, setProjectUrl] = useState("");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const request: AddProjectRequest = { path: folder.path };
    if (mode === "new") request.newTitle = title;
    if (mode === "existing") request.projectUrl = projectUrl.trim();
    if (key.trim()) request.key = key.trim();
    setBusy(true);
    setError(null);
    try {
      const result = await kban.invoke("projects:add", request);
      if (result.ok) onAdded(result.project, result.keyInHistory);
      else {
        setError(result.error);
        if (result.needsKey) setShowKey(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = !busy && !problem && (mode !== "existing" || projectUrl.trim() !== "");

  return (
    <Modal open onClose={onClose} className="add-project-modal" dismissible={!busy}>
      <form
        className="modal-panel"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) void submit();
        }}
      >
        <header className="modal-header">
          <h2>Add {folder.name}</h2>
          <p className="add-project-path">{folder.path}</p>
        </header>

        {problem ? (
          <p className="form-error">{problem}</p>
        ) : (
          <>
            <div className="desk-segmented" role="radiogroup" aria-label="Board">
              {folder.link && <Choice mode="link-file" current={mode} set={setMode} label="Board in .kban" />}
              <Choice mode="new" current={mode} set={setMode} label="New board" />
              <Choice mode="existing" current={mode} set={setMode} label="Existing board" />
            </div>

            {mode === "link-file" && folder.link && (
              <p className="add-project-note">
                This repository is linked to <strong>{folder.link.project}</strong>
                {folder.link.hasKey ? ", and its .kban file has the key." : "."}
              </p>
            )}
            {mode === "new" && (
              <label className="field">
                <span>Board name</span>
                <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
              </label>
            )}
            {mode === "existing" && (
              <label className="field">
                <span>Board link</span>
                <input
                  autoFocus
                  value={projectUrl}
                  onChange={(e) => setProjectUrl(e.target.value)}
                  placeholder="https://kban.dev/p/…"
                  spellCheck={false}
                />
              </label>
            )}
            {mode !== "new" &&
              (showKey ? (
                <label className="field">
                  <span>
                    Key<em>for a protected board</em>
                  </span>
                  <input
                    autoFocus={mode === "link-file"}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm add-project-key" onClick={() => setShowKey(true)}>
                  Add a key…
                </button>
              ))}
            <p className="add-project-note">
              The app stores the board's link in this repository's .kban file, which git ignores, and keeps the key in your Keychain.
            </p>
            <p className="add-project-note">{PROTECT_NOTE}</p>
            {error && <p className="form-error">{error}</p>}
          </>
        )}

        <footer className="modal-footer">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {problem ? "OK" : "Cancel"}
          </button>
          {!problem && (
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              {busy ? "Adding…" : mode === "new" ? "Create Board" : "Add Project"}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  );
}

/** Why every board in the app gets a key: agents here run the cards on it. */
const PROTECT_NOTE =
  "A board without a key gets one, because agents on this Mac run the cards on it: anyone with the link can still view the board, but only people with the key can change it. The key is also in the .kban file.";

function Choice({ mode, current, set, label }: { mode: Mode; current: Mode; set: (mode: Mode) => void; label: string }) {
  return (
    <button type="button" role="radio" aria-checked={mode === current} className="desk-segmented-item" onClick={() => set(mode)}>
      {label}
    </button>
  );
}

type RowState = { status: "waiting" } | { status: "adding" } | { status: "added" } | { status: "failed"; error: string };

/**
 * Adds several folders at once: each linked folder connects to the board in its .kban file, and each
 * other repository gets a new board (named after the folder unless the user renames it). Folders that
 * can't be added are listed and skipped.
 */
export function AddProjectsDialog({
  folders,
  onClose,
}: {
  folders: FolderInfo[];
  /** Called once the dialog closes, with the projects it added. */
  onClose: (added: { project: DesktopProject; keyInHistory: boolean }[]) => void;
}) {
  const [plans, setPlans] = useState(() => planFolders(folders));
  const [rows, setRows] = useState<RowState[]>(() => plans.map(() => ({ status: "waiting" })));
  const [added, setAdded] = useState<{ project: DesktopProject; keyInHistory: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = plans.filter((plan, i) => plan.action !== "skip" && rows[i]!.status !== "added").length;
  const finished = rows.some((r) => r.status === "added" || r.status === "failed");

  const setRow = (index: number, row: RowState) => setRows((all) => all.map((r, i) => (i === index ? row : r)));

  const submit = async () => {
    setBusy(true);
    const done: typeof added = [];
    for (const [index, plan] of plans.entries()) {
      const request = planRequest(plan);
      if (!request || rows[index]!.status === "added") continue;
      setRow(index, { status: "adding" });
      try {
        const result = await kban.invoke("projects:add", request);
        if (result.ok) {
          done.push({ project: result.project, keyInHistory: result.keyInHistory });
          setRow(index, { status: "added" });
        } else {
          setRow(index, { status: "failed", error: result.needsKey ? `${result.error} Add this folder on its own to enter the key.` : result.error });
        }
      } catch (err) {
        setRow(index, { status: "failed", error: err instanceof Error ? err.message : String(err) });
      }
    }
    setBusy(false);
    const all = [...added, ...done];
    setAdded(all);
    // Close by itself when everything went in; otherwise leave the failures on screen.
    if (done.length === plans.filter((p) => p.action !== "skip").length - added.length) onClose(all);
  };

  return (
    <Modal open onClose={() => onClose(added)} className="add-project-modal" dismissible={!busy}>
      <form
        className="modal-panel"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && pending > 0) void submit();
        }}
      >
        <header className="modal-header">
          <h2>Add {folders.length} folders</h2>
        </header>
        <ul className="add-projects-list">
          {plans.map((plan, i) => {
            const row = rows[i]!;
            return (
              <li key={`${plan.folder.path}-${i}`} className={`add-projects-row${plan.action === "skip" ? " is-skipped" : ""}`}>
                <div className="add-projects-folder">
                  <strong>{plan.folder.name}</strong>
                  <span className="add-project-path">{plan.folder.path}</span>
                </div>
                <div className="add-projects-board">
                  {plan.action === "skip" ? (
                    <span>{plan.reason}</span>
                  ) : row.status === "added" ? (
                    <span className="add-projects-ok">Added</span>
                  ) : row.status === "adding" ? (
                    <span>Adding…</span>
                  ) : plan.action === "link-file" ? (
                    <span title={plan.folder.link?.project}>Board in .kban</span>
                  ) : (
                    <input
                      aria-label={`Board name for ${plan.folder.name}`}
                      value={plan.title}
                      maxLength={200}
                      disabled={busy}
                      onChange={(e) =>
                        setPlans((all) => all.map((p, j) => (j === i && p.action === "new" ? { ...p, title: e.target.value } : p)))
                      }
                    />
                  )}
                </div>
                {row.status === "failed" && <p className="form-error add-projects-error">{row.error}</p>}
              </li>
            );
          })}
        </ul>
        <p className="add-project-note">
          Folders with a .kban file connect to that board; the others get a new board. To link a folder to a board
          that already exists, add it on its own.
        </p>
        <p className="add-project-note">{PROTECT_NOTE}</p>
        <footer className="modal-footer">
          <button type="button" className="btn" onClick={() => onClose(added)} disabled={busy}>
            {finished ? "Close" : "Cancel"}
          </button>
          {pending > 0 && (
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? "Adding…" : finished ? "Try Again" : `Add ${pending} ${pending === 1 ? "Project" : "Projects"}`}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  );
}
