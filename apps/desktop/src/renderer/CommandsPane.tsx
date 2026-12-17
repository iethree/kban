import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ChevronDown, ChevronRight, Ellipsis, FolderPlus, Plus, Star } from "lucide-react";
import { kban } from "./bridge";
import { loadCommands, removeFolder, saveCommands, swap, type Command, type Folder, type Library } from "./commands";
import { confirmAction, popupMenu } from "./menus";
import "./commands.css";

const newCommand = (folderId: string | null = null): Command => ({
  id: crypto.randomUUID(), name: "", prompt: "", folderId, starred: false,
});

function upsert<T extends { id: string }>(items: T[], item: T) {
  return items.some((i) => i.id === item.id) ? items.map((i) => i.id === item.id ? item : i) : [...items, item];
}

export function CommandsPane({ projectId, disabled, onFocus }: {
  projectId: string;
  disabled: boolean;
  onFocus: (id: string) => void;
}) {
  const [library, setLibrary] = useState(() => loadCommands(localStorage));
  const { folders, commands } = library;
  const [draft, setDraft] = useState<Command | Folder | null>(null);
  const [starred, setStarred] = useState(false);
  const [closed, setClosed] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState("");
  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(""), 3000);
    return () => clearTimeout(timer);
  }, [sent]);
  // The project may have changed before the supervisor replied.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = async ({ name, prompt }: Command) => {
    setSent("");
    setSending(true);
    setError("");
    try {
      const result = await kban.invoke("supervisor:command", projectId, prompt);
      if (!mounted.current) return;
      if (!result.ok) setError(result.error);
      else if (result.state.sessionId) {
        setSent(`Sent “${name}” to the supervisor.`);
        onFocus(result.state.sessionId);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setSending(false);
    }
  };

  const save = (next: Library) => {
    try {
      saveCommands(localStorage, next);
      setLibrary(next);
      setError("");
      return true;
    } catch {
      setError("Couldn’t save commands on this device.");
      return false;
    }
  };

  const remove = async (item: Folder | Command) => {
    const command = "prompt" in item;
    if (await confirmAction({
      message: `Delete “${item.name}”?`,
      detail: command ? "This removes the command from all projects." : "The commands inside will move out of this folder.",
      confirm: "Delete",
      destructive: true,
    })) {
      save(command ? { ...library, commands: commands.filter((c) => c !== item) } : removeFolder(library, item.id));
    }
  };

  const visible = commands.filter((c) => !starred || c.starred);
  const groups = starred ? folders.filter((f) => visible.some((c) => c.folderId === f.id)) : folders;

  const menu = (event: MouseEvent, item: Folder | Command, siblings: (Folder | Command)[]) => {
    const command = "prompt" in item;
    const index = siblings.indexOf(item);
    const move = (by: number) => {
      const neighbour = siblings[index + by];
      if (!neighbour) return;
      if (command && "prompt" in neighbour) save({ ...library, commands: swap(commands, item, neighbour) });
      else if (!command) save({ ...library, folders: swap(folders, item, neighbour) });
    };
    void popupMenu([
      !command && { label: "New Command…", action: () => setDraft(newCommand(item.id)) },
      { label: command ? "Edit Command…" : "Rename Folder…", action: () => setDraft(item) },
      "separator",
      { label: "Move Up", enabled: index > 0, action: () => move(-1) },
      { label: "Move Down", enabled: index < siblings.length - 1, action: () => move(1) },
      "separator",
      { label: command ? "Delete Command…" : "Delete Folder…", action: () => void remove(item) },
    ], event);
  };

  const rows = (folderId: string | null) => {
    const items = visible.filter((c) => c.folderId === folderId);
    if (!items.length && folderId) {
      return <button className="btn btn-sm btn-ghost" onClick={() => setDraft(newCommand(folderId))}><Plus size={13} /> Add command</button>;
    }
    return items.map((c) => (
      <div className="cmd-row" key={c.id} onContextMenu={(event) => menu(event, c, items)}>
        <button className="cmd-run" disabled={disabled || sending} title={c.prompt} onClick={() => void run(c)}>
          <strong>{c.name}</strong>
          <span>{c.prompt}</span>
        </button>
        <button className="btn btn-sm btn-ghost cmd-star" title={`${c.starred ? "Unstar" : "Star"} ${c.name}`} aria-pressed={c.starred}
          onClick={() => save({ ...library, commands: upsert(commands, { ...c, starred: !c.starred }) })}>
          <Star size={14} fill={c.starred ? "currentColor" : "none"} />
        </button>
        <button className="btn btn-sm btn-ghost" title={`Options for ${c.name}`} onClick={(event) => menu(event, c, items)}>
          <Ellipsis size={15} />
        </button>
      </div>
    ));
  };

  return (
    <aside className="cmd-pane" aria-label="Commands">
      {error && <p className="form-error" role="alert">{error}</p>}
      {draft ? (
        <form className="cmd-form" onKeyDown={(e) => { if (e.key === "Escape") setDraft(null); }} onSubmit={(event) => {
          event.preventDefault();
          const item = { ...draft, name: draft.name.trim() };
          if ("prompt" in item) {
            if (!save({ ...library, commands: upsert(commands, item) })) return;
            setClosed(closed.filter((id) => id !== item.folderId));
          } else if (!save({ ...library, folders: upsert(folders, item) })) return;
          setStarred(false);
          setDraft(null);
        }}>
          <label className="field">
            <span>{"prompt" in draft ? "Command name" : "Folder name"}</span>
            <input autoFocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          {"prompt" in draft && <>
            <label className="field">
              <span>Prompt</span>
              <textarea rows={7} value={draft.prompt} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
            </label>
            <label className="field">
              <span>Folder</span>
              <select value={draft.folderId ?? ""} onChange={(e) => setDraft({ ...draft, folderId: e.target.value || null })}>
                <option value="">No folder</option>
                {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </label>
          </>}
          <div className="cmd-actions">
            <button type="button" className="btn btn-sm" onClick={() => setDraft(null)}>Cancel</button>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!draft.name.trim() || ("prompt" in draft && !draft.prompt.trim())}>Save</button>
          </div>
        </form>
      ) : <>
        <div className="cmd-actions">
          <button className="btn btn-sm" onClick={() => setDraft(newCommand())}><Plus size={14} /> New command</button>
          <button className="btn btn-sm btn-ghost" title="New folder" onClick={() => setDraft({ id: crypto.randomUUID(), name: "" })}><FolderPlus size={15} /></button>
          <span className="chat-header-fill" />
          <button className="btn btn-sm btn-ghost cmd-star" title="Show starred only" aria-pressed={starred} onClick={() => setStarred(!starred)}>
            <Star size={15} fill={starred ? "currentColor" : "none"} />
          </button>
        </div>
        <p className="cmd-note" role="status">
          {sent || (disabled ? "Sending requires a connected, writable board." : "Click a command to send it to this project’s supervisor.")}
        </p>
        {!visible.length && <p className="cmd-note">{starred ? "No starred commands." : "Create a command to use it across projects."}</p>}
        {rows(null)}
        {groups.map((f) => {
          const open = !closed.includes(f.id);
          const Chevron = open ? ChevronDown : ChevronRight;
          return (
            <section key={f.id}>
              <div className="cmd-row" onContextMenu={(event) => menu(event, f, groups)}>
                <button className="cmd-folder" aria-expanded={open} onClick={() => setClosed(open ? [...closed, f.id] : closed.filter((id) => id !== f.id))}>
                  <Chevron size={14} /><strong>{f.name}</strong>
                </button>
                <button className="btn btn-sm btn-ghost" title={`Options for ${f.name}`} onClick={(event) => menu(event, f, groups)}><Ellipsis size={15} /></button>
              </div>
              {open && <div className="cmd-children">{rows(f.id)}</div>}
            </section>
          );
        })}
      </>}
    </aside>
  );
}
