import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderPlus } from "lucide-react";
import { toShortId } from "@kban/shared/ids";
import { parseProjectPath, projectPath } from "@kban/shared/urls";
import { CommentNameContext } from "@kban/board-ui/lib/comment-name";
import { MediaUploadContext, type MediaUploader } from "@kban/board-ui/lib/media";
import { PlatformProvider, type BoardPlatform } from "@kban/board-ui/platform";
import { DIRECTOR_PROJECT_ID, type DesktopProject, type FolderInfo, type MenuCommand } from "../ipc/contract";
import { AddProjectDialog, AddProjectsDialog } from "./AddProject";
import { kban } from "./bridge";
import { CommandPalette, type PaletteProps } from "./CommandPalette";
import { useDesktopCommentName } from "./comment-name";
import { projectUploader } from "./media-upload";
import { Overview } from "./Overview";
import { ProjectSidebar, useSidebarCollapsed } from "./ProjectSidebar";
import { loadFolders, moveToFolder, pickProject, saveFolders } from "./sidebar";
import { PlanUsageMeter } from "./PlanUsageMeter";
import { ProjectView, type ProjectViewKind } from "./ProjectView";
import { Toasts } from "./Toasts";
import { confirmAction, copyText } from "./menus";
import { loadWorkspace, useRestoreWorkspace } from "./workspace";

export function App() {
  const [collapsed, toggleSidebar] = useSidebarCollapsed();
  const [projects, setProjects] = useState<DesktopProject[] | null>(null);
  const [projectFolders, setProjectFolders] = useState(() => loadFolders(localStorage));
  useEffect(() => saveFolders(localStorage, projectFolders), [projectFolders]);
  const [selected, setSelected] = useState<string | null>(null);
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<ProjectViewKind>({ kind: "board" });
  const [overview, setOverview] = useState(() => location.pathname === "/all");
  const [paletteOpen, setPaletteOpen] = useState(false);
  useRestoreWorkspace(projects, selected, overview, setOverview);
  // Set when the all-projects board opens a project on a session that needs the user.
  const [focusSession, setFocusSession] = useState<{ id: string } | null>(null);
  // Set when a notification about a card opens its project.
  const [focusCard, setFocusCard] = useState<{ id: string } | null>(null);
  const commentName = useDesktopCommentName();

  const reload = useCallback(async () => {
    const [list, restored] = await Promise.all([kban.invoke("projects:list"), loadWorkspace()]);
    setProjects(list);
    setSelected((id) => pickProject(list, id, restored.projectId));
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
    setFocusCard(null);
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
      confirm: (request) => confirmAction({ ...request, destructive: true }),
    }),
    [],
  );

  const remove = async (p: DesktopProject) => {
    const ok = await confirmAction({
      message: `Remove “${p.title}” from kban?`,
      detail: "The board and the repository stay as they are, and you can add the project again.",
      confirm: "Remove",
    });
    if (!ok) return;
    await kban.invoke("projects:remove", p.id);
    setProjectFolders((current) => moveToFolder(current, p.id, null));
    await reload();
  };
  const openInVSCode = (p: DesktopProject) => void kban.invoke("app:openInVSCode", p.id);
  const reveal = (p: DesktopProject) => void kban.invoke("app:openPath", p.id, ".");
  const openOnWeb = (p: DesktopProject) => window.open(`${p.origin}${projectPath(p.id, p.title)}`);

  const project = projects?.find((p) => p.id === selected) ?? null;
  const showingProject = !!project && !(overview && projects?.length);
  useEffect(() => {
    void kban.invoke("app:setMenuState", {
      project: showingProject,
      projects: projects?.length ?? 0,
      sidebarCollapsed: collapsed,
      ...(showingProject ? {} : { section: null, panes: null, canReopenPane: false }),
    });
  }, [showingProject, projects, collapsed]);

  // The menu bar's commands for the app; ProjectView handles those for the project on screen.
  const onCommand = useRef<(command: MenuCommand) => void>(() => {});
  onCommand.current = (command) => {
    if (command === "command-palette") setPaletteOpen(true);
    else if (command === "toggle-sidebar") toggleSidebar();
    else if (command === "add-project") void chooseFolder();
    else if (command === "all-projects") setOverview(true);
    else if (command === "close-pane" && !showingProject) void kban.invoke("app:closeWindow");
    else if (project && showingProject) {
      if (command === "open-in-vscode") openInVSCode(project);
      else if (command === "reveal-project") reveal(project);
      else if (command === "open-on-web") openOnWeb(project);
      else if (command === "remove-project") void remove(project);
    }
  };
  useEffect(() => kban.on("menu:command", (command) => onCommand.current(command)), []);
  // A click on a notification, a toast or in the menu bar: show that session.
  const showSession = useCallback(
    ({ projectId, sessionId }: { projectId: string; sessionId: string }) => {
      if (projectId === DIRECTOR_PROJECT_ID) {
        setOverview(true);
        setFocusSession({ id: sessionId });
      } else select(projectId, sessionId);
    },
    [select],
  );
  useEffect(() => kban.on("app:focusSession", showSession), [showSession]);
  // A click on a notification about a card: show its project, and open the card.
  useEffect(
    () =>
      kban.on("app:focusCard", ({ projectId, cardId }) => {
        select(projectId);
        if (cardId) setFocusCard({ id: cardId });
      }),
    [select],
  );
  // Files dropped into a card go through the main process, which has the project's key.
  const upload = useMemo<MediaUploader | null>(() => (selected ? projectUploader(selected) : null), [selected]);

  const palette: PaletteProps | null = paletteOpen ? {
    projects: projects ?? [],
    onProject: (id) => id === null ? setOverview(true) : select(id),
    onClose: () => setPaletteOpen(false),
  } : null;

  return (
    <div className={`desk${collapsed ? " is-sidebar-collapsed" : ""}`}>
      <ProjectSidebar
        projects={projects}
        folders={projectFolders}
        onFoldersChange={setProjectFolders}
        selected={selected}
        overview={overview}
        collapsed={collapsed}
        onToggleCollapsed={toggleSidebar}
        onSelect={select}
        onOverview={() => setOverview(true)}
        onAdd={() => void chooseFolder()}
        projectActions={(p) => ({
          open: () => select(p.id),
          openInVSCode: () => openInVSCode(p),
          reveal: () => reveal(p),
          openOnWeb: () => openOnWeb(p),
          copyPath: () => copyText(p.repoPath),
          remove: () => void remove(p),
        })}
      />
      <main className="desk-main">
        {/* A project draws its own title bar, with its name, status and the plan's usage. */}
        {!project && !overview && (
          <div className="desk-titlebar desk-titlebar-usage">
            <PlanUsageMeter />
          </div>
        )}
        {notice && (
          <div className="desk-notice" role="status">
            <span>{notice}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
        {overview && projects?.length ? (
          <PlatformProvider value={platform}>
            <CommentNameContext.Provider value={commentName}>
              <Overview projects={projects} folders={projectFolders} onOpen={select} focusSession={focusSession} />
            </CommentNameContext.Provider>
          </PlatformProvider>
        ) : project ? (
          <PlatformProvider value={platform}>
            <MediaUploadContext.Provider value={upload}>
              <CommentNameContext.Provider value={commentName}>
                <ProjectView project={project} view={view} onView={setView} focusSession={focusSession} focusCard={focusCard} palette={palette} />
              </CommentNameContext.Provider>
            </MediaUploadContext.Provider>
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
      {palette && !showingProject && <CommandPalette {...palette} />}
      <Toasts onOpen={showSession} />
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
