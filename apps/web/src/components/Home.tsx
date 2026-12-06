import { useState } from "react";
import { ArrowRight, Bot, Ellipsis, Plus, Search, Upload, X } from "lucide-react";
import { projectColor } from "@kban/shared/colors";
import { toShortId } from "@kban/shared/ids";
import { projectPath } from "@kban/shared/urls";
import { navigate } from "../lib/router";
import { SHOWN, forgetProject, rememberProject, useRecentProjects, visibleRecent } from "../lib/recent";
import { pickJsonFile, uploadProject } from "../lib/files";
import { Logo, ThemeToggle, timeAgo } from "@kban/board-ui/ui";

export function Home() {
  const recent = useRecentProjects();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const filtered = visibleRecent(recent, query);
  const hidden = query.trim() ? 0 : recent.length - filtered.length;

  const importNew = async () => {
    setError(null);
    try {
      const file = await pickJsonFile();
      if (!file) return;
      setImporting(true);
      const id = toShortId(crypto.randomUUID());
      const doc = await uploadProject(id, file.data);
      rememberProject(id, doc.title, projectColor(doc));
      navigate(projectPath(id, doc.title));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="home">
      <header className="topbar">
        <a href="/" className="brand" onClick={(e) => e.preventDefault()}>
          <Logo />
          <span>kban</span>
        </a>
        <div className="topbar-actions">
          <ThemeToggle />
        </div>
      </header>

      <main className="home-main">
        <section className="home-hero">
          <h1>Shared boards, no sign-up.</h1>
          <p>Create a project and share the link. Anyone who has it can view and edit in real time.</p>
          <div className="home-actions">
            <button type="button" className="btn btn-primary" onClick={() => navigate(`/p/${toShortId(crypto.randomUUID())}`)}>
              <Plus size={16} />
              New project
            </button>
            <button type="button" className="btn" onClick={importNew} disabled={importing}>
              <Upload size={15} />
              {importing ? "Importing…" : "Import JSON"}
            </button>
          </div>
          {error && <p className="form-error">{error}</p>}
        </section>

        <section className="recent">
          <div className="recent-header">
            <h2>Recent projects</h2>
            {recent.length > 5 && (
              <label className="search">
                <Search size={14} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search"
                  aria-label="Search recent projects"
                />
              </label>
            )}
          </div>

          {recent.length === 0 ? (
            <div className="recent-empty">
              Projects you open in this browser will show up here. They're stored locally — keep the link to get back to
              a project from another device.
            </div>
          ) : filtered.length === 0 ? (
            <div className="recent-empty">No projects match “{query}”.</div>
          ) : (
            <ul className="recent-list">
              {filtered.map((p) => (
                <li key={p.id}>
                  <a
                    href={projectPath(p.id, p.title)}
                    className="recent-item"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                      e.preventDefault();
                      navigate(projectPath(p.id, p.title));
                    }}
                  >
                    <span className="recent-dot" style={p.color ? { background: p.color } : undefined} aria-hidden />
                    <span className="recent-title">{p.title || "Untitled project"}</span>
                    <span className="recent-meta">
                      <code>{toShortId(p.id).slice(0, 8)}</code>
                      <span>{timeAgo(p.visitedAt)}</span>
                    </span>
                    <ArrowRight size={15} className="recent-arrow" />
                  </a>
                  <button
                    type="button"
                    className="icon-btn recent-remove"
                    title="Remove from history"
                    aria-label={`Remove ${p.title || "project"} from history`}
                    onClick={() => forgetProject(p.id)}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hidden > 0 && (
            <p className="recent-more">
              Showing the {SHOWN} most recent of {recent.length}. Search to find the others.
            </p>
          )}
        </section>

        <p className="home-note">
          <Bot size={14} aria-hidden />
          <span>
            Working with an AI agent? In a project, choose <Ellipsis size={13} aria-label="the options menu" className="inline-icon" />{" "}
            → <strong>Copy agent instructions</strong> and paste them into its prompt. It can then plan and track its work with the{" "}
            <code>kban</code> CLI or the <a href="/llms.txt">HTTP API</a>. The instructions contain the project link, which
            is the key to edit it, so keep them out of public repos.
          </span>
        </p>
      </main>
    </div>
  );
}
