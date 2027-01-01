import { useEffect, useMemo, useState } from "react";
import { CircleAlert, CircleCheck, CircleDashed, CircleX, FolderGit2, LoaderCircle, WifiOff } from "lucide-react";
import { DIRECTOR_PROJECT_ID, type DesktopProject, type OverviewColumn, type ProjectOverview } from "../ipc/contract";
import { kban } from "./bridge";
import { ChatPanel } from "./chat/ChatPanel";
import { PaneSplit } from "./PaneSplit";
import { PlanUsageMeter } from "./PlanUsageMeter";
import { groupProjects, type ProjectFolder } from "./sidebar";
import { UnifiedBoard } from "./UnifiedBoard";

/** The all-projects pane shows either each project as a card, or every project's cards on one board. */
type OverviewMode = "projects" | "cards";
const MODE_KEY = "kban.overviewMode";
const FOLDER_KEY = "kban.overviewFolder";
const MODES: { id: OverviewMode; label: string; title: string }[] = [
  { id: "projects", label: "Projects", title: "Each project, by what its agents are doing" },
  { id: "cards", label: "Cards", title: "Every project's cards on one board" },
];

function useOverviewMode(): [OverviewMode, (mode: OverviewMode) => void] {
  const [mode, setMode] = useState<OverviewMode>(() => (localStorage.getItem(MODE_KEY) === "cards" ? "cards" : "projects"));
  return [
    mode,
    (next) => {
      setMode(next);
      localStorage.setItem(MODE_KEY, next);
    },
  ];
}

const COLUMNS: { id: OverviewColumn; name: string; icon: typeof CircleDashed }[] = [
  { id: "idle", name: "Idle", icon: CircleDashed },
  { id: "running", name: "Running", icon: LoaderCircle },
  { id: "needs-you", name: "Needs you", icon: CircleAlert },
  { id: "done-today", name: "Done today", icon: CircleCheck },
];

/** Keeps the overview fresh: refetches (at most every 300ms) whenever an agent, supervisor or board changes. */
function useOverview() {
  const [items, setItems] = useState<ProjectOverview[] | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    const load = () => void kban.invoke("overview:get").then((next) => live && setItems(next));
    const soon = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        load();
      }, 300);
    };
    load();
    const offs = [
      kban.on("agent:status", soon),
      kban.on("supervisor:state", soon),
      kban.on("board:state", soon),
      kban.on("projects:changed", soon),
    ];
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      for (const off of offs) off();
    };
  }, []);
  return items;
}

/**
 * Every project as a card on one board: Idle, Running, Needs you (waiting, or failed and not looked
 * at) and Done today. Or, switched to Cards, every project's cards on one board (see UnifiedBoard).
 */
export function Overview({
  projects,
  folders,
  onOpen,
  focusSession = null,
}: {
  projects: DesktopProject[];
  folders: ProjectFolder[];
  onOpen: (projectId: string, sessionId?: string) => void;
  /** A Director session to show. */
  focusSession?: { id: string } | null;
}) {
  const items = useOverview();
  const [mode, setMode] = useOverviewMode();
  const [filter, setFilter] = useState(() => localStorage.getItem(FOLDER_KEY) ?? "all");
  const groups = useMemo(() => groupProjects(projects, folders), [projects, folders]);
  const selected = folders.length ? groups.find(({ folder }) => (folder?.id ?? "") === filter) : undefined;
  const visible = selected?.projects ?? projects;
  const ids = new Set(visible.map((p) => p.id));
  const visibleItems = items?.filter((item) => ids.has(item.project.id));
  return (
    <PaneSplit
      storageKey="kban.overviewWidths"
      flex="overview"
      panes={[
        { id: "overview", label: "all projects", min: 360, width: 720, node: (
    <div className="desk-overview">
      <header className="desk-titlebar desk-project-bar">
        <span className="desk-project-name">
          {folders.length ? (
            <select
              className="select desk-folder-filter"
              aria-label="Filter by folder"
              value={selected ? filter : "all"}
              onChange={(event) => {
                setFilter(event.target.value);
                localStorage.setItem(FOLDER_KEY, event.target.value);
              }}
            >
              <option value="all">All projects</option>
              <option value="">No folder</option>
              {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            </select>
          ) : "All projects"}
        </span>
        <nav className="desk-view-switcher" aria-label="All projects view">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`desk-view-switcher-item${mode === m.id ? " is-active" : ""}`}
              aria-current={mode === m.id ? "page" : undefined}
              title={m.title}
              onClick={() => setMode(m.id)}
            >
              {m.label}
            </button>
          ))}
        </nav>
        <div className="desk-project-actions">
          <PlanUsageMeter />
        </div>
      </header>
      {!visible.length ? (
        <p className="desk-empty">{selected?.folder ? "No projects in this folder." : "All projects are in folders."}</p>
      ) : mode === "cards" ? (
        <UnifiedBoard key={selected ? filter : "all"} projects={visible} onOpenSession={(projectId, sessionId) => onOpen(projectId, sessionId)} />
      ) : (
      <div className="desk-overview-columns">
        {COLUMNS.map(({ id, name, icon: Icon }) => {
          const cards = visibleItems?.filter((i) => i.column === id) ?? [];
          return (
            <section key={id} className={`desk-overview-column is-${id}`} aria-label={name}>
              <h2>
                <Icon size={14} />
                {name}
                <span className="desk-overview-count">{cards.length}</span>
              </h2>
              {cards.map((item) => (
                <OverviewCard key={item.project.id} item={item} onOpen={onOpen} />
              ))}
            </section>
          );
        })}
      </div>
      )}
    </div>
        ) },
        {
          id: "director",
          label: "director",
          min: 280,
          width: 380,
          node: <ChatPanel project={DIRECTOR} focus={focusSession} title="Director" placeholder="Ask about your projects, or tell a supervisor what's next…" />,
        },
      ]}
    />
  );
}

/** The Director's sessions are listed and started like a project's, under its own id. */
const DIRECTOR: DesktopProject = { id: DIRECTOR_PROJECT_ID, title: "Director", origin: "", repoPath: "", hasKey: false, url: "" };

function OverviewCard({ item, onOpen }: { item: ProjectOverview; onOpen: (projectId: string, sessionId?: string) => void }) {
  const { project } = item;
  const facts = [
    item.supervisor !== "stopped" ? `Supervisor ${item.supervisor}` : "",
    item.running ? `${item.running} working` : "",
    item.failed ? `${item.failed} failed` : "",
    item.doneToday ? `${item.doneToday} done today` : "",
    item.spentToday >= 0.01 ? `$${item.spentToday.toFixed(2)} today` : "",
  ].filter(Boolean);
  return (
    <div className="desk-overview-card">
      <button type="button" className="desk-overview-open" onClick={() => onOpen(project.id)} title={project.repoPath}>
        <span className="desk-overview-title">
          <FolderGit2 size={14} strokeWidth={1.75} />
          <span>{project.title}</span>
          {item.boardStatus !== "open" && <WifiOff size={12} className="desk-overview-offline" aria-label="Board offline" />}
        </span>
        {facts.length > 0 && <span className="desk-overview-facts">{facts.join(" · ")}</span>}
      </button>
      {item.needsYou.map((n) => (
        <button
          key={n.sessionId}
          type="button"
          className={`desk-overview-need is-${n.state}`}
          onClick={() => onOpen(project.id, n.sessionId)}
          title={n.state === "failed" ? "Failed" : "Needs you"}
        >
          {n.state === "failed" ? <CircleX size={12} aria-label="Failed" /> : <CircleAlert size={12} aria-label="Needs you" />}
          <span>{n.label}</span>
        </button>
      ))}
    </div>
  );
}
