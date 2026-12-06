import { useCallback, useEffect, useMemo, useState } from "react";
import { FolderGit2, FolderPlus, LayoutGrid, Plus, Settings } from "lucide-react";
import { toShortId } from "@kban/shared/ids";
import { parseProjectPath } from "@kban/shared/urls";
import { PlatformProvider, type BoardPlatform } from "@kban/board-ui/platform";
import { DIRECTOR_PROJECT_ID, type DesktopProject, type FolderInfo } from "../ipc/contract";
import { AddProjectDialog, AddProjectsDialog } from "./AddProject";
import { kban } from "./bridge";
import { Overview } from "./Overview";
import { ProjectView, type ProjectViewKind } from "./ProjectView";

export function App() {
  const [sidebar, setSidebar] = useState(true);
  const [projects, setProjects] = useState<DesktopProject[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<ProjectViewKind>({ kind: "board" });
  const [overview, setOverview] = useState(() => location.pathname === "/all");
  // Set when the all-projects board opens a project on a session that needs the user.
  const [focusSession, setFocusSession] = useState<{ id: string } | null>(null);

  const reload = useCallback(async () => {
    const list = await kban.invoke("projects:list");
    setProjects(list);
    setSelected((id) => (id && list.some((p) => p.id === id) ? id : (list[0]?.id ?? null)));
  }, []);

  const chooseFolder = useCallback(async () => {
    const picked = await kban.invoke("projects:chooseFolder");
    if (picked.length > 0) setFolders(picked);
  }, []);

  const projectsAdded = (added: { project: DesktopProject; keyInHistory: boolean }[]) => {
    if (added.length === 0) return;
    select(added[0]!.project.id);
    void reload();
    const tracked = added.filter((a) => a.keyInHistory).map((a) => `${a.project.repoPath}/.kban`);
    if (tracked.length > 0) {
      setNotice(
        `Git tracks ${tracked.join(", ")}, so ${tracked.length === 1 ? "its key is in the repository's" : "their keys are in the repositories'"} history. Run "git rm --cached .kban", and make a new key for ${tracked.length === 1 ? "the board" : "each board"}.`,
      );
    }
  };

  useEffect(() => {
    void reload();
    const off = kban.on("projects:changed", () => void reload());
    // Reconnect straight away when the user comes back, rather than waiting for the next retry.
    const wake = () => void kban.invoke("board:wake");
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      off();
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [reload]);

  const select = useCallback((id: string, sessionId?: string) => {
    setSelected(id);
    setOverview(false);
    setView({ kind: "board" });
    setFocusSession(sessionId ? { id: sessionId } : null);
  }, []);

  // Board components link with web paths (/p/<slug>/<id>/docs/…); here those become views.
  const platform = useMemo<BoardPlatform>(
    () => ({
      navigate(to) {
        const route = parseProjectPath(new URL(to, "app://kban").pathname);
        if (!route) return;
        setSelected(toShortId(route.id));
        setOverview(false);
        setView(route.view);
      },
      async apiFetch(projectId, path) {
        const { status, body } = await kban.invoke("board:get", projectId, path);
        return new Response(body, { status, headers: { "Content-Type": "application/json" } });
      },
    }),
    [],
  );

  const remove = async (p: DesktopProject) => {
    if (!confirm(`Remove ${p.title} from the app? The board and the repository stay as they are.`)) return;
    await kban.invoke("projects:remove", p.id);
    await reload();
  };

  useEffect(
    () =>
      kban.on("menu:command", (command) => {
        if (command === "toggle-sidebar") setSidebar((open) => !open);
        if (command === "add-project") void chooseFolder();
      }),
    [chooseFolder],
  );
  // A click on a notification or in the menu bar: show that session.
  useEffect(
    () =>
      kban.on("app:focusSession", ({ projectId, sessionId }) => {
        if (projectId === DIRECTOR_PROJECT_ID) {
          setOverview(true);
          setFocusSession({ id: sessionId });
        } else select(projectId, sessionId);
      }),
    [select],
  );
  const project = projects?.find((p) => p.id === selected) ?? null;

  return (
    <div className={`desk${sidebar ? "" : " is-sidebar-hidden"}`}>
      <aside className="desk-sidebar" aria-label="Projects">
        <div className="desk-titlebar" />
        <div className="desk-section">
          Projects
          <button type="button" className="desk-section-action" onClick={() => void chooseFolder()} aria-label="Add project" title="Add Project…">
            <Plus size={14} />
          </button>
        </div>
        {projects?.length === 0 && <p className="desk-sidebar-empty">No projects yet.</p>}
        <nav className="desk-projects">
          {!!projects?.length && (
            <button
              type="button"
              className={`desk-project${overview ? " is-active" : ""}`}
              aria-current={overview ? "page" : undefined}
              onClick={() => setOverview(true)}
            >
              <LayoutGrid size={15} strokeWidth={1.75} />
              <span>All projects</span>
            </button>
          )}
          {projects?.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`desk-project${!overview && p.id === selected ? " is-active" : ""}`}
              aria-current={!overview && p.id === selected ? "page" : undefined}
              onClick={() => select(p.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                void remove(p);
              }}
              title={p.repoPath}
            >
              <FolderGit2 size={15} strokeWidth={1.75} />
              <span>{p.title}</span>
            </button>
          ))}
        </nav>
        <div className="desk-sidebar-footer">
          <button type="button" className="desk-project" onClick={() => void kban.invoke("settings:open")}>
            <Settings size={15} strokeWidth={1.75} />
            <span>Settings</span>
          </button>
        </div>
      </aside>
      <main className="desk-main">
        {/* A project draws its own title bar, with its name and status. */}
        {!project && !overview && <div className="desk-titlebar" />}
        {notice && (
          <div className="desk-notice" role="status">
            <span>{notice}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
        {overview && projects?.length ? (
          <Overview onOpen={select} focusSession={focusSession} />
        ) : project ? (
          <PlatformProvider value={platform}>
            <ProjectView project={project} view={view} onView={setView} focusSession={focusSession} />
          </PlatformProvider>
        ) : (
          projects && (
            <div className="desk-empty">
              <FolderPlus size={28} strokeWidth={1.5} />
              <h1>Add a project</h1>
              <p>Choose a repository folder. If it has a .kban file, its board connects straight away.</p>
              <button type="button" className="btn btn-primary" onClick={() => void chooseFolder()}>
                Choose Folder…
              </button>
            </div>
          )
        )}
      </main>
      {folders.length === 1 && (
        <AddProjectDialog
          folder={folders[0]!}
          onClose={() => setFolders([])}
          onAdded={(added, keyInHistory) => {
            setFolders([]);
            projectsAdded([{ project: added, keyInHistory }]);
          }}
        />
      )}
      {folders.length > 1 && (
        <AddProjectsDialog
          folders={folders}
          onClose={(added) => {
            setFolders([]);
            projectsAdded(added);
          }}
        />
      )}
    </div>
  );
}
