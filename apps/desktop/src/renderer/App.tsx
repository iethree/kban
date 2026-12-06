import { useEffect, useState } from "react";
import { FolderPlus } from "lucide-react";
import { kban } from "./bridge";

export function App() {
  const [sidebar, setSidebar] = useState(true);

  useEffect(
    () =>
      kban.on("menu:command", (command) => {
        if (command === "toggle-sidebar") setSidebar((open) => !open);
      }),
    [],
  );

  return (
    <div className={`desk${sidebar ? "" : " is-sidebar-hidden"}`}>
      <aside className="desk-sidebar" aria-label="Projects">
        <div className="desk-titlebar" />
        <div className="desk-section">Projects</div>
        <p className="desk-sidebar-empty">No projects yet.</p>
      </aside>
      <main className="desk-main">
        <div className="desk-titlebar" />
        <div className="desk-empty">
          <FolderPlus size={28} strokeWidth={1.5} />
          <h1>Add a project</h1>
          <p>Choose a repository folder. If it has a .kban file, its board connects straight away.</p>
        </div>
      </main>
    </div>
  );
}
