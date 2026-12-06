import { useState } from "react";
import { Modal } from "@kban/board-ui/ui";
import type { AddProjectRequest, DesktopProject, FolderInfo } from "../ipc/contract";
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

function Choice({ mode, current, set, label }: { mode: Mode; current: Mode; set: (mode: Mode) => void; label: string }) {
  return (
    <button type="button" role="radio" aria-checked={mode === current} className="desk-segmented-item" onClick={() => set(mode)}>
      {label}
    </button>
  );
}
