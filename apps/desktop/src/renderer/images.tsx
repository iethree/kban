import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, X } from "lucide-react";
import type { FileImage } from "../ipc/files";
import type { InlineImage } from "./chat/model";
import { kban } from "./bridge";

/**
 * Images from files, read by the main process (see "files:image"), and shown as thumbnails that
 * open larger. Only images in the project, its worktrees and the OS's temporary folders load.
 */

/** Where the images in a part of the window come from: the project, and the folder relative paths start in. */
export const ImageSource = createContext<{ projectId: string; base?: string } | null>(null);

type Loaded = { status: "loading" } | { status: "ready"; image: FileImage } | { status: "error"; error: string };

/** An image file, loaded once per path. */
export function useFileImage(projectId: string, path: string, base?: string): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setLoaded({ status: "loading" });
    kban
      .invoke("files:image", projectId, path, base)
      .catch((err: unknown) => ({ ok: false as const, error: String(err) }))
      .then((result) => live && setLoaded(result.ok ? { status: "ready", image: result.image } : { status: "error", error: result.error }));
    return () => {
      live = false;
    };
  }, [projectId, path, base]);
  return loaded;
}

/** A message or tool call shows at most this many thumbnails. */
const MAX_THUMBNAILS = 8;

/**
 * Thumbnails of images: ones that came in a message, and image files by path (absolute, or from the
 * source's folder). A file that doesn't load, e.g. one a message only mentions, isn't shown.
 */
export function Thumbnails({ paths = [], inline = [] }: { paths?: readonly string[]; inline?: readonly InlineImage[] }) {
  const source = useContext(ImageSource);
  const files = source ? paths : [];
  if (!files.length && !inline.length) return null;
  return (
    <div className="chat-images">
      {inline.slice(0, MAX_THUMBNAILS).map((image, i) => (
        <Thumbnail key={`inline:${i}`} url={image.url} label="Image" />
      ))}
      {files.slice(0, Math.max(0, MAX_THUMBNAILS - inline.length)).map((path) => (
        <FileThumbnail key={path} projectId={source!.projectId} base={source!.base} path={path} />
      ))}
    </div>
  );
}

function FileThumbnail({ projectId, base, path }: { projectId: string; base?: string; path: string }) {
  const loaded = useFileImage(projectId, path, base);
  if (loaded.status === "error") return null;
  if (loaded.status === "loading") return <span className="chat-image is-loading" aria-label={`Loading ${path}`} />;
  return <Thumbnail url={loaded.image.url} label={path} open={{ projectId, path: loaded.image.path }} />;
}

function Thumbnail({ url, label, open }: { url: string; label: string; open?: { projectId: string; path: string } }) {
  const [big, setBig] = useState(false);
  return (
    <>
      <button type="button" className="chat-image" onClick={() => setBig(true)} title={`${label} (click to enlarge)`}>
        <img src={url} alt={label} draggable={false} />
      </button>
      {big && <Lightbox url={url} label={label} open={open} onClose={() => setBig(false)} />}
    </>
  );
}

/** An image at full size, over the window. Escape, the close button or a click outside it closes it. */
export function Lightbox({ url, label, open, onClose }: { url: string; label: string; open?: { projectId: string; path: string }; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the lightbox closes, not the pane under it.
      e.stopPropagation();
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const openInApp = async () => {
    if (!open) return;
    const result = await kban.invoke("app:openPath", open.projectId, open.path);
    setError(result.ok ? null : result.error);
  };
  return createPortal(
    <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={label} onClick={onClose}>
      <figure onClick={(e) => e.stopPropagation()}>
        <img src={url} alt={label} />
        <figcaption>
          <span className="image-lightbox-label">{error ?? label}</span>
          {open && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openInApp()} title="Open with its default app">
              <ExternalLink size={13} />
              Open
            </button>
          )}
          <button type="button" ref={close} className="btn btn-ghost btn-sm" onClick={onClose} title="Close (Esc)">
            <X size={13} />
          </button>
        </figcaption>
      </figure>
    </div>,
    document.body,
  );
}
