import type { ConnectionStatus } from "@kban/client/connection";

/** The connection badge in a project's header. */
export function SyncStatus({
  status,
  peers,
  pending,
  readOnly,
  rejected = null,
}: {
  status: ConnectionStatus;
  peers: number;
  pending: number;
  readOnly: boolean;
  /** Why the server turned down this client's last edit, until one goes through again. */
  rejected?: { error: string; code?: string } | null;
}) {
  let tone = "live";
  let label = peers > 1 ? `${peers} online` : "Live";
  let title = peers > 1 ? `${peers} people have this project open` : "Connected. Changes sync in real time.";
  if (status === "locked") {
    tone = "offline";
    label = "Locked";
    title = "This project needs a key";
  } else if (status === "connecting") {
    tone = "pending";
    label = "Connecting…";
    title = "Connecting to the project";
  } else if (status === "offline") {
    tone = "offline";
    label = pending > 0 ? `Offline · ${pending} unsaved` : "Offline";
    title = "Reconnecting. Your changes will sync when the connection returns.";
  } else if (rejected) {
    tone = "offline";
    label = rejected.code === "project_full" ? "Project full" : "Edit not saved";
    title = rejected.error;
  } else if (pending > 0) {
    tone = "pending";
    label = "Saving…";
  } else if (readOnly) {
    label = "Read-only";
    title = "You can view this project but not edit it. Enter a key to edit.";
  }
  return (
    <span className={`sync sync-${tone}`} title={title} aria-live="polite">
      <span className="sync-dot" />
      {label}
    </span>
  );
}
