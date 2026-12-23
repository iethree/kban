import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ExternalLink, FileCode, Folder, FolderOpen, RefreshCw } from "lucide-react";
import { rovingItem, useRovingFocus } from "@kban/board-ui/lib/useRovingFocus";
import type { DesktopProject } from "../../ipc/contract";
import type { FileEntry, FilePreview } from "../../ipc/files";
import { kban } from "../bridge";
import { isImagePath } from "../chat/model";
import { Lightbox, useFileImage } from "../images";
import { formatSize, lineNumbers } from "./code";
import { highlight, isLoaded, languageFor, languageLabel, loadLanguage } from "./highlight";

/** A folder's listing, as loaded. */
type Listing = { status: "loading" } | { status: "error"; error: string } | { status: "ready"; entries: FileEntry[]; more: boolean };
type Shown = { status: "loading"; path: string } | { status: "error"; path: string; error: string } | { status: "ready"; file: FilePreview };

/** The project's repository, read-only: a file tree and the file picked in it. */
export function CodePanel({ project }: { project: DesktopProject }) {
  const navigation = useRovingFocus<HTMLElement>("tree");
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([""]));
  const [shown, setShown] = useState<Shown | null>(null);
  /** The file last asked for, so a slow answer for an earlier one doesn't replace it. */
  const wanted = useRef<string | null>(null);

  const load = useCallback(
    async (dir: string) => {
      setListings((current) => (current[dir]?.status === "ready" ? current : { ...current, [dir]: { status: "loading" } }));
      const result = await kban.invoke("files:list", project.id, dir).catch((err: unknown) => ({ ok: false as const, error: String(err) }));
      setListings((current) => ({
        ...current,
        [dir]: result.ok ? { status: "ready", entries: result.entries, more: result.more } : { status: "error", error: result.error },
      }));
    },
    [project.id],
  );

  const openFile = useCallback(
    async (path: string) => {
      wanted.current = path;
      setShown((current) => (current?.status === "ready" && current.file.path === path ? current : { status: "loading", path }));
      const result = await kban.invoke("files:read", project.id, path).catch((err: unknown) => ({ ok: false as const, error: String(err) }));
      if (wanted.current !== path) return;
      setShown(result.ok ? { status: "ready", file: result.file } : { status: "error", path, error: result.error });
    },
    [project.id],
  );

  useEffect(() => {
    void load("");
  }, [load]);

  const toggle = (dir: string) => {
    const open = !expanded.has(dir);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(dir);
      else next.delete(dir);
      return next;
    });
    if (open && listings[dir]?.status !== "ready") void load(dir);
  };

  /** Reads the open folders and file again, e.g. after an agent changed them. */
  const refresh = () => {
    for (const dir of expanded) void load(dir);
    const path = shown?.status === "ready" ? shown.file.path : shown?.path;
    if (path) void openFile(path);
  };

  const selected = shown?.status === "ready" ? shown.file.path : shown?.path;

  const renderDir = (dir: string, depth: number) => {
    const listing = listings[dir];
    if (!listing || listing.status === "loading") return <p className="code-tree-note" style={{ paddingLeft: indent(depth) }}>Loading…</p>;
    if (listing.status === "error") return <p className="code-tree-note is-error" style={{ paddingLeft: indent(depth) }}>{listing.error}</p>;
    if (!listing.entries.length) return <p className="code-tree-note" style={{ paddingLeft: indent(depth) }}>Empty</p>;
    return (
      <ul>
        {listing.entries.map((entry) => {
          const open = entry.kind === "dir" && expanded.has(entry.path);
          return (
            <li key={entry.path} data-roving-group={entry.kind === "dir" || undefined}>
              <button
                {...rovingItem}
                type="button"
                className={`code-tree-item${entry.path === selected ? " is-selected" : ""}`}
                style={{ paddingLeft: indent(depth) }}
                title={entry.path}
                aria-expanded={entry.kind === "dir" ? open : undefined}
                aria-current={entry.path === selected ? "true" : undefined}
                onClick={() => (entry.kind === "dir" ? toggle(entry.path) : void openFile(entry.path))}
              >
                {entry.kind === "dir" ? (
                  <>
                    <ChevronRight size={12} className={`code-tree-chevron${open ? " is-open" : ""}`} />
                    {open ? <FolderOpen size={14} /> : <Folder size={14} />}
                  </>
                ) : (
                  <>
                    <span className="code-tree-chevron" />
                    <FileCode size={14} />
                  </>
                )}
                <span className="code-tree-name">{entry.name}</span>
              </button>
              {open && renderDir(entry.path, depth + 1)}
            </li>
          );
        })}
        {listing.more && <li className="code-tree-note" style={{ paddingLeft: indent(depth) }}>Too many files to list them all.</li>}
      </ul>
    );
  };

  return (
    <aside className="code-pane" aria-label="Code">
      <header className="chat-header code-header">
        <strong>Code</strong>
        <span className="terminal-cwd" title={project.repoPath}>
          {project.repoPath.split("/").filter(Boolean).pop() ?? ""}
        </span>
        <span className="chat-header-fill" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={refresh} title="Read the files again">
          <RefreshCw size={14} />
        </button>
      </header>
      <div className="code-body">
        <nav {...navigation} tabIndex={-1} className="code-tree" aria-label="Files">
          {renderDir("", 0)}
        </nav>
        <section className="code-view" aria-label={selected ? `File ${selected}` : "File"}>
          {!shown ? <p className="code-view-note">Pick a file to see it here.</p> : <FileView shown={shown} projectId={project.id} />}
        </section>
      </div>
    </aside>
  );
}

const indent = (depth: number) => 6 + depth * 12;

function FileView({ shown, projectId }: { shown: Shown; projectId: string }) {
  const path = shown.status === "ready" ? shown.file.path : shown.path;
  const [openError, setOpenError] = useState<string | null>(null);
  useEffect(() => setOpenError(null), [path]);
  const text = shown.status === "ready" ? shown.file.text : null;
  const gutter = useMemo(() => (text === null ? "" : lineNumbers(text)), [text]);
  const language = useMemo(() => (text === null ? null : languageFor(path, text)), [path, text]);
  const loaded = useLanguage(language);
  const html = useMemo(() => (text !== null && language && loaded ? highlight(text, language) : null), [text, language, loaded]);
  const openInApp = async () => {
    const result = await kban.invoke("app:openPath", projectId, path);
    setOpenError(result.ok ? null : result.error);
  };

  return (
    <>
      <div className="code-view-bar">
        <span className="code-view-path" title={path}>
          {path}
        </span>
        {language && loaded && <span className="code-view-language">{languageLabel(language)}</span>}
        {shown.status === "ready" && <span className="code-view-size">{formatSize(shown.file.size)}</span>}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openInApp()} title="Open with its default app">
          <ExternalLink size={14} />
        </button>
      </div>
      {openError && <p className="form-error code-view-note">{openError}</p>}
      {shown.status === "loading" ? (
        <p className="code-view-note">Loading…</p>
      ) : shown.status === "error" ? (
        <p className="form-error code-view-note">{shown.error}</p>
      ) : shown.file.text === null && isImagePath(shown.file.path) ? (
        <ImageView projectId={projectId} path={shown.file.path} />
      ) : shown.file.text === null ? (
        <p className="code-view-note">This is a binary file, so it isn't shown.</p>
      ) : (
        <>
          {shown.file.truncated && <p className="code-view-note">This file is large: only its start is shown.</p>}
          <div className="code-scroll">
            <pre className="code-gutter" aria-hidden="true">
              {gutter}
            </pre>
            <pre className="code-text">
              {html === null ? (
                <code>{shown.file.text}</code>
              ) : (
                // Sanitised in highlight(): only <span class="hljs-…"> around the file's escaped text.
                <code className={`hljs language-${language}`} dangerouslySetInnerHTML={{ __html: html }} />
              )}
            </pre>
          </div>
        </>
      )}
    </>
  );
}

/** Whether `language` is loaded, loading it if it isn't; false for plain text. */
function useLanguage(language: string | null): boolean {
  const [, setLoads] = useState(0);
  useEffect(() => {
    if (!language || isLoaded(language)) return;
    let live = true;
    void loadLanguage(language).then((ok) => {
      if (ok && live) setLoads((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [language]);
  return language !== null && isLoaded(language);
}

/** An image in the repository, fitted to the pane; a click shows it at full size. */
function ImageView({ projectId, path }: { projectId: string; path: string }) {
  const loaded = useFileImage(projectId, path);
  const [big, setBig] = useState(false);
  if (loaded.status === "loading") return <p className="code-view-note">Loading…</p>;
  if (loaded.status === "error") return <p className="form-error code-view-note">{loaded.error}</p>;
  return (
    <div className="code-image">
      <button type="button" onClick={() => setBig(true)} title="Click to enlarge">
        <img src={loaded.image.url} alt={path} draggable={false} />
      </button>
      {big && <Lightbox url={loaded.image.url} label={path} open={{ projectId, path: loaded.image.path }} onClose={() => setBig(false)} />}
    </div>
  );
}
