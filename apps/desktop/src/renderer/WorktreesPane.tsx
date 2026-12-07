import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ARCHIVE_DAYS, type ProjectWorktrees, type WorktreeView } from "../ipc/worktrees";
import { kban } from "./bridge";
import { ago, cleanUpSummary, worktreeTags, worktreeTitle } from "./worktree-labels";
import "./worktrees.css";

/**
 * The worktrees and branches the app made for cards, with what each holds. Clean up removes the
 * ones that hold nothing that hasn't landed; Delete… removes one that does, after a confirmation,
 * keeping its work under refs/kban/archive/. `projectId` null lists every project, with a filter.
 */
export function WorktreesList({ projectId }: { projectId: string | null }) {
  const [lists, setLists] = useState<ProjectWorktrees[] | null>(null);
  const [filter, setFilter] = useState<string>("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLists(await kban.invoke("worktrees:list", projectId));
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    try {
      setNote(await fn());
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setSelected(new Set());
      await load();
      setBusy(false);
    }
  };
  const cleanUp = (project: string | null, ids: string[] | null) =>
    run(async () => cleanUpSummary(await kban.invoke("worktrees:cleanUp", project, ids)));
  const remove = (project: string, w: WorktreeView) =>
    run(async () => {
      const r = await kban.invoke("worktrees:delete", project, w.id);
      if (r.ok) return r.archivedAs ? `Deleted. The work is kept as ${r.archivedAs}.` : "Deleted.";
      return "cancelled" in r ? null : r.error;
    });
  const toggle = (key: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (!lists) return <p className="settings-detail">Looking for worktrees…</p>;
  const shown = lists.filter((p) => !filter || p.projectId === filter);
  const removable = shown.reduce((n, p) => n + p.worktrees.filter((w) => w.removable).length, 0);

  return (
    <div className="wt">
      <div className="wt-toolbar">
        {projectId === null && lists.length > 1 && (
          <select className="wt-filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Project">
            <option value="">All projects</option>
            {lists.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.title}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void run(async () => null)} title="Look again">
          <RefreshCw size={13} /> Refresh
        </button>
        <span className="wt-spacer" />
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || removable === 0}
          title="Removes every worktree and branch that holds nothing that hasn't landed and that no worker is using"
          onClick={() => void cleanUp(filter || projectId, null)}
        >
          Clean Up{removable ? ` ${removable}` : ""}
        </button>
      </div>
      <p className="settings-detail">
        Clean up removes worktrees and branches with nothing that hasn't landed. Work that hasn't landed is never removed
        unless you delete it yourself, and then it's kept under refs/kban/archive/ for {ARCHIVE_DAYS} days.
      </p>
      {note && <p className="wt-note">{note}</p>}

      {shown.map((p) => {
        const picked = p.worktrees.filter((w) => selected.has(`${p.projectId}\n${w.id}`));
        return (
          <div key={p.projectId} className="wt-project">
            {projectId === null && (
              <div className="wt-project-head">
                <strong>{p.title}</strong>
                <span className="settings-detail">{p.worktrees.length ? `${p.worktrees.length} worktree${p.worktrees.length === 1 ? "" : "s"}` : "None"}</span>
                <span className="wt-spacer" />
                {picked.length > 0 && (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void cleanUp(p.projectId, picked.map((w) => w.id))}>
                    Clean Up Selected
                  </button>
                )}
              </div>
            )}
            {p.error && <p className="settings-warning">{p.error}</p>}
            {!p.error && p.worktrees.length === 0 && projectId !== null && <p className="settings-detail">No worktrees.</p>}
            {p.worktrees.map((w) => {
              const key = `${p.projectId}\n${w.id}`;
              return (
                <div key={key} className="wt-row">
                  <input
                    type="checkbox"
                    aria-label={`Select ${worktreeTitle(w)}`}
                    checked={selected.has(key)}
                    disabled={busy || !w.removable}
                    title={w.removable ? "Select to clean up" : (w.keptBecause ?? undefined)}
                    onChange={() => toggle(key)}
                  />
                  <div className="wt-main">
                    <div className="wt-title">
                      <span>{worktreeTitle(w)}</span>
                      {worktreeTags(w).map((t) => (
                        <span key={t.label} className={`wt-tag is-${t.tone}`}>
                          {t.label}
                        </span>
                      ))}
                    </div>
                    <div className="wt-meta">
                      {w.branch && <code>{w.branch}</code>}
                      {w.target && <span>→ {w.target}</span>}
                      {w.createdAt && <span>made {ago(w.createdAt)}</span>}
                      {w.lastUsedAt && <span>used {ago(w.lastUsedAt)}</span>}
                    </div>
                    {w.onDisk && <code className="wt-path">{w.path}</code>}
                    {!w.removable && w.keptBecause && <span className="settings-detail">{w.keptBecause}</span>}
                  </div>
                  <div className="wt-actions">
                    {w.removable && (
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void cleanUp(p.projectId, [w.id])}>
                        Remove
                      </button>
                    )}
                    {w.deletable && (
                      <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void remove(p.projectId, w)}>
                        Delete…
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {projectId !== null && picked.length > 0 && (
              <button type="button" className="btn btn-sm wt-selected" disabled={busy} onClick={() => void cleanUp(p.projectId, picked.map((w) => w.id))}>
                Clean Up Selected
              </button>
            )}
            {p.archived.length > 0 && (
              <details className="wt-archived">
                <summary>
                  {p.archived.length} archived from deleted worktrees (kept {ARCHIVE_DAYS} days)
                </summary>
                {p.archived.map((a) => (
                  <div key={a.ref} className="wt-meta">
                    <code>{a.ref}</code>
                    <span>{ago(a.at)}</span>
                  </div>
                ))}
                <p className="settings-detail">
                  To get one back: <code>git branch &lt;name&gt; &lt;ref&gt;</code> in the repository.
                </p>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
