import { useEffect, useState } from "react";
import { CircleAlert, CircleX, X } from "lucide-react";
import type { StatusNotice } from "../ipc/contract";
import { kban } from "./bridge";

/** How long a toast stays, unless the pointer is over it. */
const TOAST_MS = 8000;
/** At most this many at once; older ones make way. */
const MAX_TOASTS = 3;

type Toast = StatusNotice & { key: number };

/**
 * News that comes while the user is looking at the app (an agent failed, say), in the corner of the
 * window rather than as a notification. A click shows the session.
 */
export function Toasts({ onOpen }: { onOpen: (notice: StatusNotice) => void }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  useEffect(() => {
    let next = 0;
    return kban.on("app:toast", (notice) => setToasts((list) => [...list.filter((t) => t.sessionId !== notice.sessionId), { ...notice, key: next++ }].slice(-MAX_TOASTS)));
  }, []);
  const dismiss = (key: number) => setToasts((list) => list.filter((t) => t.key !== key));
  if (!toasts.length) return null;
  return (
    <div className="desk-toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <ToastItem key={t.key} toast={t} onOpen={() => (dismiss(t.key), onOpen(t))} onDismiss={() => dismiss(t.key)} />
      ))}
    </div>
  );
}

function ToastItem({ toast, onOpen, onDismiss }: { toast: Toast; onOpen: () => void; onDismiss: () => void }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(onDismiss, TOAST_MS);
    return () => clearTimeout(timer);
    // onDismiss is a new function each render; the toast's key is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, toast.key]);
  const Icon = toast.kind === "failed" ? CircleX : CircleAlert;
  return (
    <div className={`desk-toast is-${toast.kind}`} onPointerEnter={() => setPaused(true)} onPointerLeave={() => setPaused(false)}>
      <button type="button" className="desk-toast-open" onClick={onOpen} title="Show the session">
        <Icon size={15} className="desk-toast-icon" aria-hidden />
        <span className="desk-toast-text">
          <strong>{toast.title}</strong>
          <span>{toast.body}</span>
        </span>
      </button>
      <button type="button" className="btn btn-ghost btn-sm desk-toast-close" onClick={onDismiss} aria-label="Dismiss">
        <X size={13} />
      </button>
    </div>
  );
}
