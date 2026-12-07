import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowDownUp, Check, CircleArrowDown, FolderGit2, LayoutGrid, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, X } from "lucide-react";
import type { AgentStatus, AvailableUpdate, DesktopProject } from "../ipc/contract";
import { kban } from "./bridge";
import { useAgentStatuses } from "./statuses";
import {
  SORTS,
  filterProjects,
  lastActivity,
  loadCollapsed,
  loadOrder,
  loadSeen,
  loadSort,
  monogram,
  moveProject,
  projectActivity,
  saveCollapsed,
  saveOrder,
  saveSeen,
  saveSort,
  shiftProject,
  sortProjects,
  stepProject,
  type ProjectActivity,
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

const DOT_LABEL: Record<Exclude<ProjectActivity, null>, string> = {
  "needs-you": "An agent needs you",
  failed: "An agent failed",
  running: "Agents working",
  unseen: "Finished work you haven't seen",
};

function ActivityDot({ activity }: { activity: ProjectActivity }) {
  if (!activity) return null;
  return <span className={`desk-project-dot is-${activity}`} role="img" aria-label={DOT_LABEL[activity]} title={DOT_LABEL[activity]} />;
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
  /** Right-click on a project. */
  onContextMenu: (project: DesktopProject, event: MouseEvent) => void;
}

/**
 * The projects down the side of the window: filter them, sort them or drag them into order (Option
 * with the arrow keys moves the focused one), and collapse the sidebar to a rail of monograms. A dot
 * beside each project shows its agents' status (see `projectActivity`).
 */
export function ProjectSidebar({ projects, selected, overview, collapsed, onToggleCollapsed, onSelect, onOverview, onAdd, onContextMenu }: ProjectSidebarProps) {
  const statuses = useAgentStatuses();
  const openProjectId = overview ? null : selected;
  const seen = useSeen(projects, openProjectId, statuses);
  const [since] = useState(() => Date.now());
  const [sort, setSort] = useState(() => loadSort(localStorage));
  const [order, setOrder] = useState(() => loadOrder(localStorage));
  const [query, setQuery] = useState("");
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const dragging = useRef<string | null>(null);

  const activity = useMemo(() => projectActivity(statuses.values(), seen, since, openProjectId), [statuses, seen, since, openProjectId]);
  const sorted = useMemo(() => sortProjects(projects ?? [], sort, order, lastActivity(statuses.values())), [projects, sort, order, statuses]);
  const visible = useMemo(() => (collapsed ? sorted : filterProjects(sorted, query)), [sorted, query, collapsed]);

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
  const onDragOver = (id: string) => (e: DragEvent<HTMLElement>) => {
    if (!dragging.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    if (drop?.id !== id || drop.after !== after) setDrop({ id, after });
  };
  const endDrag = () => {
    dragging.current = null;
    setDrop(null);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const id = dragging.current;
    if (id && drop) {
      const ids = sorted.map((p) => p.id);
      const before = drop.after ? (ids[ids.indexOf(drop.id) + 1] ?? null) : drop.id;
      arrange(moveProject(ids, id, before));
    }
    endDrag();
  };
  const onProjectKeyDown = (id: string) => (e: KeyboardEvent) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    arrange(shiftProject(sorted.map((p) => p.id), visible.map((p) => p.id), id, e.key === "ArrowUp" ? -1 : 1));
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
      const id = stepProject(sorted.map((p) => p.id), openProjectId, command === "next-project" ? 1 : -1);
      if (id) onSelect(id);
    }
  };
  useEffect(() => kban.on("menu:command", (command) => onCommand.current(command)), []);

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setQuery("");
      e.currentTarget.blur();
    } else if (e.key === "Enter" && visible[0]) {
      onSelect(visible[0].id);
    }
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
              <button type="button" className="desk-section-action" onClick={onAdd} aria-label="Add project" title="Add Project…">
                <Plus size={14} />
              </button>
            </span>
          </div>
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
            className={`desk-project${overview ? " is-active" : ""}`}
            aria-current={overview ? "page" : undefined}
            aria-label={collapsed ? "All projects" : undefined}
            title={collapsed ? "All projects" : undefined}
            onClick={onOverview}
          >
            <LayoutGrid size={15} strokeWidth={1.75} />
            {!collapsed && <span>All projects</span>}
          </button>
        )}
        {query && !collapsed && !visible.length && <p className="desk-sidebar-empty">No matches.</p>}
        {visible.map((p) => {
          const active = !overview && p.id === selected;
          const dot = activity.get(p.id) ?? null;
          const dropping = drop?.id === p.id ? (drop.after ? " is-drop-after" : " is-drop-before") : "";
          return (
            <button
              key={p.id}
              type="button"
              className={`desk-project${active ? " is-active" : ""}${dropping}`}
              aria-current={active ? "page" : undefined}
              aria-label={collapsed ? `${p.title}${dot ? ` (${DOT_LABEL[dot]})` : ""}` : undefined}
              draggable
              onDragStart={onDragStart(p.id)}
              onDragOver={onDragOver(p.id)}
              onDrop={onDrop}
              onDragEnd={endDrag}
              onKeyDown={onProjectKeyDown(p.id)}
              onClick={() => onSelect(p.id)}
              onContextMenu={(e) => onContextMenu(p, e)}
              title={collapsed ? p.title : p.repoPath}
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
