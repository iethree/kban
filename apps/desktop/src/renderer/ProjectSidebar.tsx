import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowDownUp, Check, ChevronDown, ChevronRight, CircleArrowDown, Ellipsis, Folder, FolderGit2, FolderPlus, LayoutGrid, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, X } from "lucide-react";
import type { AgentStatus, AvailableUpdate, DesktopProject } from "../ipc/contract";
import { ActivityDot, DOT_LABEL } from "./ActivityDot";
import { kban } from "./bridge";
import { projectMenu, type ProjectMenuActions } from "./menu-items";
import { confirmAction, popupMenu } from "./menus";
import { useAgentStatuses } from "./statuses";
import {
  SORTS,
  filterProjects,
  groupProjects,
  lastActivity,
  loadCollapsed,
  loadOrder,
  loadSeen,
  loadSort,
  monogram,
  moveProject,
  moveToFolder,
  projectActivity,
  saveCollapsed,
  saveOrder,
  saveSeen,
  saveSort,
  shiftProject,
  sortProjects,
  stepProject,
  type ProjectFolder,
  type ProjectSort,
} from "./sidebar";

/** Whether the sidebar is collapsed to a rail of project monograms, remembered between launches. */
export function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(localStorage));
  const toggle = useCallback(() => {
    setCollapsed((was) => {
      saveCollapsed(localStorage, !was);
      return !was;
    });
  }, []);
  return [collapsed, toggle] as const;
}

/**
 * When the user last looked at each project, for the failed and unseen dots. The open project counts as seen while
 * it's open, and as of the moment the user leaves it.
 */
function useSeen(projects: DesktopProject[] | null, openProjectId: string | null, statuses: ReadonlyMap<string, AgentStatus>) {
  const [seen, setSeen] = useState(() => loadSeen(localStorage));
  const mark = useCallback((ids: (string | null)[], all?: DesktopProject[]) => {
    setSeen((prev) => {
      const now = Date.now();
      const next = { ...prev };
      let changed = false;
      for (const id of ids) if (id) ((next[id] = now), (changed = true));
      // Projects seen for the first time start now, so work from before doesn't light them up.
      for (const p of all ?? []) if (next[p.id] === undefined) ((next[p.id] = now), (changed = true));
      if (!changed) return prev;
      saveSeen(localStorage, next);
      return next;
    });
  }, []);
  useEffect(() => {
    if (projects) mark([], projects);
  }, [projects, mark]);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    mark([previous.current, openProjectId]);
    previous.current = openProjectId;
  }, [openProjectId, mark]);
  // Work that finishes while the project is open is seen too, even if the app quits before the user leaves it.
  useEffect(() => {
    if (openProjectId && [...statuses.values()].some((s) => s.projectId === openProjectId && s.changedAt > (seen[openProjectId] ?? 0))) {
      mark([openProjectId]);
    }
  }, [statuses, openProjectId, seen, mark]);
  return seen;
}

/** The newer release the main process last found (it checks hourly), or null. */
function useAvailableUpdate(): AvailableUpdate | null {
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  useEffect(() => {
    let live = true;
    const off = kban.on("app:update", setUpdate);
    void kban.invoke("app:update").then((u) => live && setUpdate(u));
    return () => {
      live = false;
      off();
    };
  }, []);
  return update;
}

/** Beside Settings when there's a newer release: a click offers to install it. */
function UpdateButton() {
  const update = useAvailableUpdate();
  if (!update) return null;
  const label = `kban ${update.version} is available`;
  return (
    <button type="button" className="desk-project desk-update" onClick={() => void kban.invoke("app:checkForUpdates")} aria-label={label} title={`${label}. Click to update.`}>
      <CircleArrowDown size={15} strokeWidth={1.75} />
    </button>
  );
}

/** The sort menu: a button in the section header and a short list of orders. */
function SortMenu({ sort, onSort }: { sort: ProjectSort; onSort: (sort: ProjectSort) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    setOpen(false);
    root.current?.querySelector<HTMLButtonElement>(".desk-section-action")?.focus();
  };
  return (
    <div className="desk-sort" ref={root} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="desk-section-action"
        aria-label="Sort projects"
        title={`Sort: ${SORTS.find((s) => s.id === sort)?.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ArrowDownUp size={13} />
      </button>
      {open && (
        <div className="desk-sort-menu" role="menu" aria-label="Sort projects">
          {SORTS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="menuitemradio"
              aria-checked={s.id === sort}
              autoFocus={s.id === sort}
              onClick={() => {
                onSort(s.id);
                setOpen(false);
              }}
            >
              <span className="desk-sort-check">{s.id === sort && <Check size={12} />}</span>
              {s.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface ProjectSidebarProps {
  projects: DesktopProject[] | null;
  /** The project on screen, unless the all-projects board is. */
  selected: string | null;
  overview: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelect: (projectId: string) => void;
  onOverview: () => void;
  onAdd: () => void;
  folders: ProjectFolder[];
  onFoldersChange: (folders: ProjectFolder[]) => void;
  projectActions: (project: DesktopProject) => ProjectMenuActions;
}

/**
 * The projects down the side of the window: filter them, sort them or drag them into order (Option
 * with the arrow keys moves the focused one), and collapse the sidebar to a rail of monograms. A dot
 * beside each project shows its agents' status (see `projectActivity`).
 */
export function ProjectSidebar({
  projects, selected, overview, collapsed, onToggleCollapsed, onSelect, onOverview, onAdd,
  folders, onFoldersChange, projectActions,
}: ProjectSidebarProps) {
  const statuses = useAgentStatuses();
  const openProjectId = overview ? null : selected;
  const seen = useSeen(projects, openProjectId, statuses);
  const [since] = useState(() => Date.now());
  const [sort, setSort] = useState(() => loadSort(localStorage));
  const [order, setOrder] = useState(() => loadOrder(localStorage));
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<{ id?: string; name: string; projectId?: string } | null>(null);
  const [closed, setClosed] = useState<string[]>([]);
  const [drop, setDrop] = useState<{ folderId: string | null; id?: string; after: boolean } | null>(null);
  const dragging = useRef<string | null>(null);

  const activity = useMemo(() => projectActivity(statuses.values(), seen, since, openProjectId), [statuses, seen, since, openProjectId]);
  const sorted = useMemo(() => sortProjects(projects ?? [], sort, order, lastActivity(statuses.values())), [projects, sort, order, statuses]);
  const groups = useMemo(() => groupProjects(sorted, folders), [sorted, folders]);
  const searching = !collapsed && !!query.trim();
  const visible = searching
    ? groups.map(({ folder, projects }) => ({ folder, projects: filterProjects(projects, query, folder?.name) }))
        .filter((group) => group.projects.length)
    : groups;

  // Reveal a project opened from outside the sidebar, including by Previous/Next Project.
  const activeFolder = folders.find((f) => openProjectId && f.projectIds.includes(openProjectId))?.id;
  useEffect(() => {
    if (activeFolder) setClosed((ids) => ids.filter((id) => id !== activeFolder));
  }, [openProjectId, activeFolder]);

  const move = (projectId: string, folderId: string | null) => {
    const current = folders.find((folder) => folder.projectIds.includes(projectId));
    if ((current?.id ?? null) !== folderId) onFoldersChange(moveToFolder(folders, projectId, folderId));
    if (folderId) setClosed(closed.filter((id) => id !== folderId));
  };
  const newFolder = (projectId?: string) => {
    if (collapsed) onToggleCollapsed();
    setDraft({ name: "", projectId });
  };
  const duplicate = draft && folders.some((f) => f.id !== draft.id && f.name.toLowerCase() === draft.name.trim().toLowerCase());
  const saveDraft = () => {
    if (!draft || !draft.name.trim() || duplicate) return;
    const name = draft.name.trim();
    if (draft.id) {
      onFoldersChange(folders.map((f) => f.id === draft.id ? { ...f, name } : f));
    } else {
      const id = crypto.randomUUID();
      const next = [...folders, { id, name, projectIds: [] }];
      onFoldersChange(draft.projectId ? moveToFolder(next, draft.projectId, id) : next);
    }
    setQuery("");
    setDraft(null);
  };
  const deleteFolder = async (folder: ProjectFolder) => {
    if (await confirmAction({
      message: `Delete “${folder.name}”?`,
      detail: "The projects inside will move to the top level.",
      confirm: "Delete",
      destructive: true,
    })) {
      onFoldersChange(folders.filter((f) => f.id !== folder.id));
      if (draft?.id === folder.id) setDraft(null);
    }
  };
  const folderMenu = (folder: ProjectFolder, event: MouseEvent) => void popupMenu([
    { label: "Rename Folder…", action: () => setDraft({ id: folder.id, name: folder.name }) },
    { label: "Delete Folder…", action: () => void deleteFolder(folder) },
  ], event);

  const showProjectMenu = (p: DesktopProject, current: ProjectFolder | null, event: MouseEvent) => {
    const entries = projectMenu(projectActions(p), [
      ...groups.map(({ folder }) => ({
        label: folder?.name ?? "No folder",
        checked: folder === current,
        enabled: folder !== current,
        action: () => move(p.id, folder?.id ?? null),
      })),
      "separator",
      { label: "New Folder…", action: () => newFolder(p.id) },
    ]);
    void popupMenu(entries, event);
  };

  const changeSort = (next: ProjectSort) => {
    setSort(next);
    saveSort(localStorage, next);
  };
  /** Keeps `ids` as the manual order and switches to it, so what the user arranged stays put. */
  const arrange = (ids: string[]) => {
    setOrder(ids);
    saveOrder(localStorage, ids);
    changeSort("manual");
  };

  const onDragStart = (id: string) => (e: DragEvent) => {
    dragging.current = id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("application/x-kban-project", id);
  };
  const onDragOver = (folderId: string | null, id?: string) => (e: DragEvent<HTMLElement>) => {
    if (!dragging.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const box = e.currentTarget.getBoundingClientRect();
    const after = !!id && e.clientY > box.top + box.height / 2;
    if (drop?.folderId !== folderId || drop.id !== id || drop.after !== after) setDrop({ folderId, id, after });
  };
  const droppingInto = (folderId: string | null) => drop?.folderId === folderId && !drop.id;
  const endDrag = () => {
    dragging.current = null;
    setDrop(null);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const id = dragging.current;
    if (id && drop) move(id, drop.folderId);
    if (id && drop?.id) {
      const ids = sorted.map((p) => p.id);
      const before = drop.after ? (ids[ids.indexOf(drop.id) + 1] ?? null) : drop.id;
      arrange(moveProject(ids, id, before));
    }
    endDrag();
  };
  const onProjectKeyDown = (id: string, siblings: DesktopProject[]) => (e: KeyboardEvent) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    arrange(shiftProject(sorted.map((p) => p.id), siblings.map((p) => p.id), id, e.key === "ArrowUp" ? -1 : 1));
  };

  // Project > Switch Project… focuses the filter (Return opens the first match); Previous and Next go
  // up and down the list as it's sorted.
  const filter = useRef<HTMLInputElement>(null);
  const [focusFilter, setFocusFilter] = useState(false);
  useEffect(() => {
    if (!focusFilter || collapsed) return;
    setFocusFilter(false);
    filter.current?.focus();
    filter.current?.select();
  }, [focusFilter, collapsed]);
  const onCommand = useRef<(command: string) => void>(() => {});
  onCommand.current = (command) => {
    if (command === "switch-project") {
      if (collapsed) onToggleCollapsed();
      setFocusFilter(true);
    } else if (command === "previous-project" || command === "next-project") {
      const id = stepProject(groups.flatMap((g) => g.projects.map((p) => p.id)), openProjectId, command === "next-project" ? 1 : -1);
      if (id) onSelect(id);
    }
  };
  useEffect(() => kban.on("menu:command", (command) => onCommand.current(command)), []);

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setQuery("");
      e.currentTarget.blur();
    } else if (e.key === "Enter") {
      const first = visible.find((group) => group.projects.length)?.projects[0];
      if (first) onSelect(first.id);
    }
  };

  const projectRow = (p: DesktopProject, folder: ProjectFolder | null, siblings: DesktopProject[]) => {
    const folderId = folder?.id ?? null;
    const active = !overview && p.id === selected;
    const dot = activity.get(p.id) ?? null;
    const dropping = drop?.id === p.id ? (drop.after ? " is-drop-after" : " is-drop-before") : "";
    return (
      <button
        key={p.id}
        type="button"
        className={`desk-project${folder && !collapsed ? " in-folder" : ""}${active ? " is-active" : ""}${dropping}`}
        aria-current={active ? "page" : undefined}
        aria-label={collapsed ? `${p.title}${dot ? ` (${DOT_LABEL[dot]})` : ""}` : undefined}
        draggable
        onDragStart={onDragStart(p.id)}
        onDragOver={onDragOver(folderId, p.id)}
        onDrop={onDrop}
        onDragEnd={endDrag}
        onKeyDown={onProjectKeyDown(p.id, siblings)}
        onClick={() => onSelect(p.id)}
        onContextMenu={(e) => showProjectMenu(p, folder, e)}
        title={collapsed && folder ? `${folder.name} / ${p.title}` : collapsed ? p.title : p.repoPath}
      >
        {collapsed ? (
          <span className="desk-project-monogram" aria-hidden>
            {monogram(p.title)}
            <ActivityDot activity={dot} />
          </span>
        ) : (
          <>
            <FolderGit2 size={15} strokeWidth={1.75} />
            <span className="desk-project-title">{p.title}</span>
            <ActivityDot activity={dot} />
          </>
        )}
      </button>
    );
  };

  return (
    <aside className={`desk-sidebar${collapsed ? " is-collapsed" : ""}`} aria-label="Projects">
      <div className="desk-titlebar desk-sidebar-titlebar">
        {!collapsed && (
          <button type="button" className="desk-section-action" onClick={onToggleCollapsed} aria-label="Collapse sidebar" title="Collapse Sidebar">
            <PanelLeftClose size={15} />
          </button>
        )}
      </div>
      {collapsed ? (
        <div className="desk-section">
          <button type="button" className="desk-section-action" onClick={onToggleCollapsed} aria-label="Expand sidebar" title="Expand Sidebar">
            <PanelLeftOpen size={15} />
          </button>
        </div>
      ) : (
        <>
          <div className="desk-section">
            <span>Projects</span>
            <span className="desk-section-actions">
              {!!projects?.length && <SortMenu sort={sort} onSort={changeSort} />}
              <button type="button" className="desk-section-action" onClick={() => newFolder()} aria-label="New folder" title="New Folder…">
                <FolderPlus size={14} />
              </button>
              <button type="button" className="desk-section-action" onClick={onAdd} aria-label="Add project" title="Add Project…">
                <Plus size={14} />
              </button>
            </span>
          </div>
          {draft && (
            <form
              className="desk-search"
              onSubmit={(event) => { event.preventDefault(); saveDraft(); }}
              onKeyDown={(event) => { if (event.key === "Escape") setDraft(null); }}
            >
              <Folder size={13} />
              <input
                autoFocus
                aria-label="Folder name"
                placeholder="Folder name"
                maxLength={120}
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
              <button className="desk-section-action" type="submit" aria-label="Save folder" disabled={!draft.name.trim() || !!duplicate}>
                <Check size={13} />
              </button>
              <button className="desk-section-action" type="button" aria-label="Cancel" onClick={() => setDraft(null)}>
                <X size={13} />
              </button>
            </form>
          )}
          {duplicate && <p className="desk-sidebar-empty" role="alert">Folder name already in use.</p>}
          {!!projects?.length && (
            <label className="desk-search">
              <Search size={12} aria-hidden />
              <input
                ref={filter}
                type="text"
                value={query}
                placeholder="Filter"
                aria-label="Filter projects"
                spellCheck={false}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onSearchKeyDown}
              />
              {query && (
                <button type="button" className="desk-search-clear" aria-label="Clear filter" onClick={() => setQuery("")}>
                  <X size={11} />
                </button>
              )}
            </label>
          )}
        </>
      )}
      {projects?.length === 0 && !collapsed && <p className="desk-sidebar-empty">No projects yet.</p>}
      <nav className="desk-projects">
        {!!projects?.length && (
          <button
            type="button"
            className={`desk-project${overview ? " is-active" : ""}${droppingInto(null) ? " is-drop-folder" : ""}`}
            onDragOver={onDragOver(null)}
            onDrop={onDrop}
            aria-current={overview ? "page" : undefined}
            aria-label={collapsed ? "All projects" : undefined}
            title={collapsed ? "All projects" : undefined}
            onClick={onOverview}
          >
            <LayoutGrid size={15} strokeWidth={1.75} />
            {!collapsed && <span>All projects</span>}
          </button>
        )}
        {searching && !visible.length && <p className="desk-sidebar-empty">No matches.</p>}
        {visible.map(({ folder, projects: siblings }) => {
          const open = !folder || collapsed || searching || !closed.includes(folder.id);
          const Chevron = open ? ChevronDown : ChevronRight;
          return (
            <Fragment key={folder?.id ?? "root"}>
              {folder && !collapsed && (
                <div
                  className={`desk-folder${droppingInto(folder.id) ? " is-drop-folder" : ""}`}
                  onDragOver={onDragOver(folder.id)}
                  onDrop={onDrop}
                  onContextMenu={(event) => folderMenu(folder, event)}
                >
                  <button type="button" className="desk-project" aria-expanded={open} title={folder.name}
                    onClick={() => {
                      setQuery("");
                      setClosed(open ? [...closed, folder.id] : closed.filter((id) => id !== folder.id));
                    }}>
                    <Chevron size={12} />
                    <Folder size={15} strokeWidth={1.75} />
                    <span className="desk-project-title">{folder.name}</span>
                    <span className="desk-folder-count">{siblings.length}</span>
                  </button>
                  <button type="button" className="desk-section-action" aria-label={`Options for ${folder.name}`} onClick={(event) => folderMenu(folder, event)}>
                    <Ellipsis size={14} />
                  </button>
                </div>
              )}
              {open && siblings.map((p) => projectRow(p, folder, siblings))}
            </Fragment>
          );
        })}
      </nav>
      <div className="desk-sidebar-footer">
        {collapsed && (
          <button type="button" className="desk-project" onClick={onAdd} aria-label="Add project" title="Add Project…">
            <Plus size={15} strokeWidth={1.75} />
          </button>
        )}
        <div className="desk-settings-row">
          <button
            type="button"
            className="desk-project"
            onClick={() => void kban.invoke("settings:open")}
            aria-label={collapsed ? "Settings" : undefined}
            title={collapsed ? "Settings" : undefined}
          >
            <Settings size={15} strokeWidth={1.75} />
            {!collapsed && <span>Settings</span>}
          </button>
          <UpdateButton />
        </div>
      </div>
    </aside>
  );
}
