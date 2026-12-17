import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Command, FolderGit2, LayoutGrid, Search, Settings, SquareKanban } from "lucide-react";
import type { Doc } from "@kban/shared/types";
import type { DesktopProject } from "../ipc/contract";
import { kban } from "./bridge";
import { loadCommands } from "./commands";
import { paletteActions, searchPalette, type PaletteAction } from "./palette";
import type { LayoutPane } from "./PaneLayout";
import type { Pane } from "./panes";
import { useRunCommand } from "./useRunCommand";

export interface PaletteProps {
  projects: DesktopProject[];
  onProject: (id: string | null) => void;
  onClose: () => void;
}

interface PaletteProject {
  id: string;
  doc: Doc | null;
  panes: Record<Pane, Pick<LayoutPane, "label" | "icon">>;
  canSend: boolean;
  onPane: (pane: Pane) => void;
  onCard: (id: string) => void;
  onSession: (id: string) => void;
}

const icons = { Project: FolderGit2, Settings, Command, Card: SquareKanban };

export function CommandPalette({ projects, onProject, onClose, project }: PaletteProps & { project?: PaletteProject }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [library] = useState(() => loadCommands(localStorage));
  const { run, sending, error, setError } = useRunCommand((id) => {
    onClose();
    project?.onSession(id);
  });
  const actions = useMemo(() => paletteActions(projects, project && {
    panes: project.panes,
    commands: library.commands,
    cards: Object.values(project.doc?.cards ?? {}),
  }), [projects, project, library]);
  const hits = useMemo(() => {
    // Like Find Cards, search the entire board but only draw its top 50 matches.
    let cards = 0;
    return searchPalette(actions, query).filter((action) => action.kind !== "Card" || ++cards <= 50);
  }, [actions, query]);
  const current = Math.min(active, hits.length - 1);
  const selected = hits[current];

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current, query]);

  const pick = (action: PaletteAction) => {
    if (sending) return;
    if (action.kind === "Command") {
      if (project?.canSend) void run(project.id, action.command);
      return;
    }
    onClose();
    switch (action.kind) {
      case "Project": return onProject(action.id);
      case "Pane": return project?.onPane(action.id);
      case "Card": return project?.onCard(action.id);
      case "Settings": return void kban.invoke("settings:open");
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (hits.length) setActive((current + step + hits.length) % hits.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (selected && !event.repeat) pick(selected);
    }
  };

  return (
    <dialog ref={dialog} className="modal search-modal" aria-label="Command palette"
      onKeyDown={onKeyDown} onCancel={onClose}
      onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="search-panel">
        <div className="search-field">
          <Search size={16} aria-hidden />
          <input ref={input} role="combobox" aria-label="Search actions" aria-autocomplete="list"
            aria-controls={list} aria-expanded={!!selected} aria-activedescendant={selected && `${list}-${current}`}
            placeholder={project ? "Search projects, panes, commands, settings or cards (#123)" : "Search projects or settings"}
            spellCheck={false} value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0); setError(""); }} />
        </div>
        <ul id={list} className="search-results" role="listbox" aria-label="Actions">
          {hits.map((action, i) => {
            const Icon = action.kind === "Pane" ? project!.panes[action.id].icon
              : action.kind === "Project" && !action.id ? LayoutGrid : icons[action.kind];
            const disabled = action.kind === "Command" && !project?.canSend;
            return (
              <li key={i} id={`${list}-${i}`} role="option" aria-selected={i === current}
                aria-disabled={disabled || sending} className={`search-result${i === current ? " is-active" : ""}`}
                onMouseMove={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(action)}>
                <Icon size={15} />
                {action.kind === "Card" && <span className="search-result-number">#{action.number}</span>}
                <span className="search-result-main">
                  <span className="search-result-title">{action.label}</span>
                  {action.kind === "Command" && <span className="search-result-snippet">{action.command.prompt}</span>}
                </span>
                <span className="search-result-assignee">{action.kind === "Command" ? "Send to supervisor" : action.kind}</span>
              </li>
            );
          })}
        </ul>
        {!selected && <p className="search-empty">No matches.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="desk-palette-help">
          {selected?.kind === "Command" && !project?.canSend
            ? "Sending requires a connected, writable board."
            : "↑ ↓  Navigate     ↵  Select     Esc  Close"}
        </div>
      </div>
    </dialog>
  );
}
