import { useState } from "react";
import { KeyRound } from "lucide-react";
import { KEY_RE } from "@kban/shared/keys";
import { Modal } from "./ui";

export type KeyProblem = "required" | "invalid" | null;

/** The key field and its checks, shared by the locked page and the read-only viewer's dialog. */
function KeyForm({
  title,
  intro,
  submitLabel,
  onKey,
  onCancel,
}: {
  title: string;
  intro: string;
  submitLabel: string;
  onKey: (key: string) => void;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className="modal-panel key-prompt-panel"
      onSubmit={(e) => {
        e.preventDefault();
        const key = value.trim();
        if (!KEY_RE.test(key)) return setError("A key is 16 letters and digits.");
        setError(null);
        onKey(key);
      }}
    >
      <div className="modal-header">
        <h2>
          <KeyRound size={18} /> {title}
        </h2>
        <p>{intro}</p>
      </div>
      <label className="field">
        <span>Key</span>
        <input
          autoFocus
          className="key-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          maxLength={64}
        />
      </label>
      {error && <p className="key-error">{error}</p>}
      <div className="modal-footer">
        {onCancel && (
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={!value.trim()}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

const INVALID_KEY = "That key doesn't work for this project. It may have been revoked. Enter another key.";

/** Shown instead of the board when the project needs a key this browser doesn't have. */
export function KeyPrompt({ problem, onKey }: { problem: KeyProblem; onKey: (key: string) => void }) {
  return (
    <div className="key-prompt">
      <KeyForm
        title="This project needs a key"
        intro={
          problem === "invalid"
            ? INVALID_KEY
            : "The project's owners protected it with keys. Enter a key to open it. Anyone who can open the project can create one for you, from Keys… in the project menu."
        }
        submitLabel="Open project"
        onKey={onKey}
      />
    </div>
  );
}

/** For someone viewing a read-only project: enter a key to be able to edit it. */
export function EnterKeyDialog({
  problem,
  onKey,
  onClose,
}: {
  problem: KeyProblem;
  onKey: (key: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal open onClose={onClose} className="key-modal">
      <KeyForm
        title="Edit this project"
        intro={
          problem === "invalid"
            ? INVALID_KEY
            : "People without a key can only look at this project. Enter a key to edit it. Anyone who can edit the project can create one for you, from Keys… in the project menu."
        }
        submitLabel="Use key"
        onKey={onKey}
        onCancel={onClose}
      />
    </Modal>
  );
}
