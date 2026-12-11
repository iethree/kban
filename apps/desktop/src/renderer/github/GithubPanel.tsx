import { useCallback, useEffect, useRef, useState } from "react";
import { CircleCheck, CircleDot, CircleX, ExternalLink, GitBranch, GitPullRequest, GitPullRequestDraft, RefreshCw, X } from "lucide-react";
import { timeAgo } from "@kban/board-ui/ui";
import type { DesktopProject } from "../../ipc/contract";
import type { GithubResult, PullRequest } from "../../ipc/github";
import { kban } from "../bridge";
import { checksLabel, problemHelp, pullsPageUrl, REVIEW_LABEL } from "./github";

/** An open pane asks again this often; the main process answers from its cache within a minute. */
const POLL_MS = 2 * 60_000;

/**
 * The open pull requests on GitHub for the branches in the project's repository, through the user's
 * `gh` sign-in. Read-only: each links to GitHub, and to its card when it's a worker's branch.
 */
export function GithubPanel({
  project,
  onClose,
  cardFor,
  onOpenCard,
}: {
  project: DesktopProject;
  onClose: () => void;
  /** The board's card with this number, if there is one. */
  cardFor: (number: number) => { id: string; title: string } | null;
  onOpenCard: (cardId: string) => void;
}) {
  const [result, setResult] = useState<GithubResult | null>(null);
  const [loading, setLoading] = useState(false);
  const asked = useRef(0);

  const load = useCallback(
    async (refresh: boolean) => {
      const ask = ++asked.current;
      setLoading(true);
      const next = await kban
        .invoke("github:pulls", project.id, refresh)
        .catch((err: unknown): GithubResult => ({ ok: false, problem: "failed", error: String(err) }));
      if (ask !== asked.current) return;
      setResult(next);
      setLoading(false);
    },
    [project.id],
  );

  useEffect(() => {
    void load(false);
    const timer = setInterval(() => void load(false), POLL_MS);
    const onFocus = () => void load(false);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  const repoName = project.repoPath.split("/").filter(Boolean).pop() ?? "";

  return (
    <aside className="gh-pane" aria-label="Pull requests">
      <header className="chat-header gh-header">
        <strong>Pull requests</strong>
        {result?.ok && result.repoUrl ? (
          <a className="terminal-cwd gh-repo-link" href={pullsPageUrl(result.repoUrl)} target="_blank" rel="noreferrer" title="Open pull requests on GitHub">
            {repoName}
            <ExternalLink size={12} />
          </a>
        ) : (
          <span className="terminal-cwd" title={project.repoPath}>
            {repoName}
          </span>
        )}
        <span className="chat-header-fill" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load(true)} disabled={loading} title="Ask GitHub again">
          <RefreshCw size={14} className={loading ? "gh-spin" : undefined} />
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close pull requests" title="Close pull requests">
          <X size={14} />
        </button>
      </header>
      <div className="gh-body">
        {!result ? (
          <p className="gh-note">Asking GitHub…</p>
        ) : !result.ok ? (
          <div className="gh-note">
            <p className="form-error">{result.error}</p>
            {problemHelp(result.problem) && <p>{problemHelp(result.problem)}</p>}
            <button type="button" className="btn btn-sm" onClick={() => void load(true)} disabled={loading}>
              Try again
            </button>
          </div>
        ) : !result.pulls.length ? (
          <p className="gh-note">
            No open pull requests for this repository's {result.branches === 1 ? "branch" : `${result.branches} branches`}.
          </p>
        ) : (
          <ul className="gh-list">
            {result.pulls.map((pull) => (
              <PullRow key={pull.number} pull={pull} card={pull.cardNumber === null ? null : cardFor(pull.cardNumber)} onOpenCard={onOpenCard} />
            ))}
          </ul>
        )}
      </div>
      {result?.ok && (
        <footer className="gh-footer">
          {result.pulls.length} open · checked {timeAgo(result.fetchedAt)}
        </footer>
      )}
    </aside>
  );
}

function PullRow({ pull, card, onOpenCard }: { pull: PullRequest; card: { id: string; title: string } | null; onOpenCard: (cardId: string) => void }) {
  const checks = checksLabel(pull.checks);
  const updated = Date.parse(pull.updatedAt);
  return (
    <li className="gh-pull">
      <span className={`gh-pull-icon${pull.isDraft ? " is-draft" : ""}`} title={pull.isDraft ? "Draft" : "Open"}>
        {pull.isDraft ? <GitPullRequestDraft size={15} /> : <GitPullRequest size={15} />}
      </span>
      <div className="gh-pull-main">
        <a className="gh-pull-title" href={pull.url} target="_blank" rel="noreferrer" title="Open on GitHub">
          {pull.title || "Untitled"} <span className="gh-pull-number">#{pull.number}</span>
        </a>
        <div className="gh-pull-meta">
          <span className="gh-branch" title={pull.branch === pull.headRefName ? pull.branch : `${pull.branch} (${pull.headRefName} on GitHub)`}>
            <GitBranch size={12} />
            {pull.branch}
          </span>
          {pull.baseRefName && <span>into {pull.baseRefName}</span>}
          {pull.author && <span>{pull.author}</span>}
          {Number.isFinite(updated) && <span>{timeAgo(updated)}</span>}
        </div>
        <div className="gh-pull-tags">
          {pull.isDraft && <span className="gh-tag">Draft</span>}
          {checks && (
            <span className={`gh-tag gh-checks is-${pull.checks.state}`}>
              {pull.checks.state === "failing" ? <CircleX size={12} /> : pull.checks.state === "pending" ? <CircleDot size={12} /> : <CircleCheck size={12} />}
              {checks}
            </span>
          )}
          {pull.review && <span className={`gh-tag gh-review is-${pull.review}`}>{REVIEW_LABEL[pull.review]}</span>}
          {card && (
            <button type="button" className="gh-tag gh-card" onClick={() => onOpenCard(card.id)} title={card.title}>
              Card #{pull.cardNumber}
            </button>
          )}
        </div>
      </div>
    </li>
  );
}
