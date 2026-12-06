import { useCallback, useEffect, useState } from "react";
import { FolderGit2, FolderPlus, Plus } from "lucide-react";
import type { DesktopProject, FolderInfo } from "../ipc/contract";
import { AddProjectDialog } from "./AddProject";
import { kban } from "./bridge";

export function App() {
  const [sidebar, setSidebar] = useState(true);
  const [projects, setProjects] = useState<DesktopProject[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [folder, setFolder] = useState<FolderInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const list = await kban.invoke("projects:list");
    setProjects(list);
    setSelected((id) => (id && list.some((p) => p.id === id) ? id : (list[0]?.id ?? null)));
  }, []);

  const chooseFolder = useCallback(async () => {
    const picked = await kban.invoke("projects:chooseFolder");
    if (picked) setFolder(picked);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(
    () =>
      kban.on("menu:command", (command) => {
        if (command === "toggle-sidebar") setSidebar((open) => !open);
        if (command === "add-project") void chooseFolder();
      }),
    [chooseFolder],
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
          {projects?.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`desk-project${p.id === selected ? " is-active" : ""}`}
              aria-current={p.id === selected ? "page" : undefined}
              onClick={() => setSelected(p.id)}
              title={p.repoPath}
            >
              <FolderGit2 size={15} strokeWidth={1.75} />
              <span>{p.title}</span>
            </button>
          ))}
        </nav>
      </aside>
      <main className="desk-main">
        <div className="desk-titlebar" />
        {notice && (
          <div className="desk-notice" role="status">
            <span>{notice}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
        {project ? (
          <ProjectPane project={project} onRemove={() => void kban.invoke("projects:remove", project.id).then(reload)} />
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
      {folder && (
        <AddProjectDialog
          folder={folder}
          onClose={() => setFolder(null)}
          onAdded={(added, keyInHistory) => {
            setFolder(null);
            setSelected(added.id);
            void reload();
            if (keyInHistory) {
              setNotice(
                `Git tracks ${added.repoPath}/.kban, so its key is in the repository's history. Run "git rm --cached .kban", and make a new key for the board.`,
              );
            }
          }}
        />
      )}
    </div>
  );
}

/** Stands in for the board until the desktop board view lands. */
function ProjectPane({ project, onRemove }: { project: DesktopProject; onRemove: () => void }) {
  return (
    <div className="desk-empty">
      <FolderGit2 size={28} strokeWidth={1.5} />
      <h1>{project.title}</h1>
      <p>{project.repoPath}</p>
      <p>
        <a href={project.url}>{project.url}</a>
      </p>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onRemove}>
        Remove from App
      </button>
    </div>
  );
}
