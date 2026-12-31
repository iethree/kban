import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ArrowUp, ChevronLeft, File, Folder, ListPlus, Paperclip, X } from "lucide-react";
import { DIRECTOR_PROJECT_ID } from "../../ipc/contract";
import type { FileEntry } from "../../ipc/files";
import { kban } from "../bridge";
import type { ChatItem } from "./model";

export interface ComposerHandle {
  focus: () => void;
  append: (text: string) => void;
}

// Keep unsent prompts across pane and session changes, only in this window.
const drafts = new Map<string, string>();

export function Composer({
  ref,
  projectId,
  sessionId,
  items = [],
  placeholder,
  queued = false,
  describedBy,
  controls,
  onSend,
}: {
  ref?: Ref<ComposerHandle>;
  projectId: string;
  sessionId?: string;
  items?: ChatItem[];
  placeholder: string;
  queued?: boolean;
  describedBy?: string;
  controls: ReactNode;
  onSend: (text: string) => Promise<boolean>;
}) {
  const key = JSON.stringify([projectId, sessionId]);
  const [text, setText] = useState(() => drafts.get(key) ?? "");
  const [sending, setSending] = useState(false);
  const [picking, setPicking] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const history = useRef<{ prompts: string[]; index: number } | null>(null);

  const edit = (value: string, position?: number) => {
    history.current = null;
    if (value) drafts.set(key, value);
    else drafts.delete(key);
    caret.current = position ?? null;
    setText(value);
  };

  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.focus();
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    append: (addition) => {
      const next = text ? text + "\n\n" + addition : addition;
      edit(next, next.length);
    },
  }));

  const insertPath = (path: string) => {
    setPicking(false);
    const el = input.current!;
    const before = text.slice(0, el.selectionStart);
    const prefix = before + (/\S$/.test(before) ? " " : "") + "`" + path + "` ";
    edit(prefix + text.slice(el.selectionEnd), prefix.length);
  };

  // Freeze the sequence while browsing, even if the transcript changes underneath.
  const recall = (direction: number) => {
    if (!history.current) {
      if (text || direction > 0) return false;
      const prompts = items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
      if (!prompts.length) return false;
      history.current = { prompts, index: prompts.length };
    }
    const cursor = history.current;
    cursor.index = Math.max(0, cursor.index + direction);
    const prompt = cursor.prompts[cursor.index] ?? "";
    if (!prompt) history.current = null;
    caret.current = prompt.length;
    setText(prompt);
    return true;
  };

  const submit = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    input.current?.focus();
    try {
      if (await onSend(text.trim())) {
        // A send can finish after switching sessions or starting another draft.
        if (drafts.get(key) === text) drafts.delete(key);
        history.current = null;
        setText((current) => (current === text ? "" : current));
      }
    } finally {
      setSending(false);
    }
  };
  const action = queued ? "Queue message" : describedBy ? "Send answer" : "Send";
  return (
    <form
      className="chat-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setPicking(false);
      }}
    >
      {picking && (
        <FilePicker
          projectId={projectId}
          onPick={insertPath}
          onClose={() => {
            setPicking(false);
            input.current?.focus();
          }}
        />
      )}
      <textarea
        ref={input}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder.replace(/…$/, "")}
        aria-describedby={describedBy}
        title="Enter to send · Shift+Enter for a new line · ↑ in an empty reply for previous prompts"
        rows={2}
        onFocus={() => setPicking(false)}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void submit();
          } else if (!e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            if (recall(e.key === "ArrowUp" ? -1 : 1)) e.preventDefault();
          }
        }}
      />
      <div className="chat-controls">
        {projectId !== DIRECTOR_PROJECT_ID && (
          <button
            type="button"
            className="chat-action"
            title="Reference a repository file"
            aria-label="Reference a repository file"
            aria-expanded={picking}
            onClick={() => setPicking(!picking)}
          >
            <Paperclip size={15} />
          </button>
        )}
        {controls}
        <button type="submit" className="chat-send" disabled={!text.trim() || sending} aria-label={action} title={action + " (Enter)"}>
          {queued ? <ListPlus size={17} /> : <ArrowUp size={17} />}
        </button>
      </div>
    </form>
  );
}

/** Reference a repository-relative path in the prompt. Workers read it in their own worktree. */
function FilePicker({ projectId, onPick, onClose }: { projectId: string; onPick: (path: string) => void; onClose: () => void }) {
  const [dir, setDir] = useState("");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [status, setStatus] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  useEffect(() => {
    let live = true;
    setStatus("Loading…");
    void kban
      .invoke("files:list", projectId, dir)
      .then((result) => {
        if (!live) return;
        if (result.ok) setEntries(result.entries);
        setStatus(!result.ok ? result.error : result.more ? "Showing the first " + result.entries.length + " entries" : "");
      })
      .catch(() => {
        if (live) setStatus("Could not load this folder.");
      });
    return () => {
      live = false;
    };
  }, [dir, projectId]);

  // Keep the list cheap to render while the agent streams and when browsing large folders.
  const filter = query.toLowerCase();
  const filtered = entries.filter((entry) => entry.name.toLowerCase().includes(filter));
  const matches = filtered.slice(0, 100);
  const note = filtered.length > matches.length ? "Showing the first 100 matches. Type to narrow the list." : status;
  const go = (next: string) => {
    setDir(next);
    setEntries([]);
    setQuery("");
    setIndex(0);
    input.current?.focus();
  };
  const pick = (entry: FileEntry) => (entry.kind === "dir" ? go(entry.path) : onPick(entry.path));
  const up = () => go(dir.split("/").slice(0, -1).join("/"));
  useLayoutEffect(() => {
    document.getElementById(list + index)?.scrollIntoView?.({ block: "nearest" });
  }, [list, index, query, entries]);

  return (
    <div
      className="chat-files"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="chat-files-head">
        <button className="chat-action" type="button" aria-label="Parent folder" disabled={!dir} onClick={up}>
          <ChevronLeft size={14} />
        </button>
        <strong title={dir}>{dir || "Repository files"}</strong>
        <button className="chat-action" type="button" aria-label="Close file picker" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <input
        autoFocus
        ref={input}
        value={query}
        role="combobox"
        aria-label="Filter files"
        placeholder="Filter this folder…"
        aria-expanded
        aria-controls={list}
        aria-activedescendant={matches[index] ? list + index : undefined}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            if (matches[index]) pick(matches[index]);
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            if (matches.length) setIndex((index + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length);
          } else if (e.key === "Backspace" && !query && dir) up();
        }}
      />
      <div id={list} role="listbox" aria-label="Repository files">
        {matches.map((entry, i) => (
          <div
            key={entry.path}
            id={list + i}
            role="option"
            aria-selected={i === index}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(entry)}
          >
            {entry.kind === "dir" ? <Folder size={14} /> : <File size={14} />}
            <span>{entry.name}</span>
          </div>
        ))}
      </div>
      {(note || !matches.length) && <p role="status">{note || "No matching files"}</p>}
    </div>
  );
}
