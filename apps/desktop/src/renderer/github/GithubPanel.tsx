import { useCallback, useEffect, useRef, useState } from "react";
import { CircleCheck, CircleDot, CircleX, ExternalLink, GitBranch, GitMerge, GitPullRequest, GitPullRequestDraft, RefreshCw } from "lucide-react";
import { rovingItem, useRovingFocus } from "@kban/board-ui/lib/useRovingFocus";
import { timeAgo } from "@kban/board-ui/ui";
import type { DesktopProject } from "../../ipc/contract";
import { PULLS_PAGE, type ChecksSummary, type GithubResult, type PullRequest, type PullState } from "../../ipc/github";
import { kban } from "../bridge";
import { checksTooltip, problemHelp, pullsPageUrl, REVIEW_LABEL } from "./github";

/** An open pane asks again this often; the main process answers from its cache within a minute. */
const POLL_MS = 2 * 60_000;

const TABS: { state: PullState; label: string; title: string }[] = [
  { state: "open", label: "Open", title: "Open pull requests for this repository's branches" },
  { state: "merged", label: "Merged", title: "Your recently merged pull requests" },
];

/**
 * Pull requests on GitHub, through the user's `gh` sign-in: the open ones for the branches in the
 * project's repository, or the user's recently merged ones. Each list starts at PULLS_PAGE and grows
 * by as many at a time. Read-only: each links to GitHub, and to its card when it's a worker's branch.
 */
export function GithubPanel({
  project,
  cardFor,
  onOpenCard,
}: {
  project: DesktopProject;
  /** The board's card with this number, if there is one. */
  cardFor: (number: number) => { id: string; title: string } | null;
  onOpenCard: (cardId: string) => void;
}) {
  const filters = useRovingFocus("horizontal", { activate: true });
  const pulls = useRovingFocus();
  const [tab, setTab] = useState<PullState>("open");
  const [limits, setLimits] = useState<Record<PullState, number>>({ open: PULLS_PAGE, merged: PULLS_PAGE });
  const [results, setResults] = useState<Partial<Record<PullState, GithubResult>>>({});
  const [loading, setLoading] = useState(false);
  const asked = useRef(0);
  const limit = limits[tab];

  const load = useCallback(
    async (refresh: boolean) => {
      const ask = ++asked.current;
      setLoading(true);
      const next = await kban
        .invoke("github:pulls", project.id, refresh, tab, limit)
        .catch((err: unknown): GithubResult => ({ ok: false, problem: "failed", error: String(err) }));
      if (ask !== asked.current) return;
      setResults((all) => ({ ...all, [tab]: next }));
      setLoading(false);
    },
    [project.id, tab, limit],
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

  const result = results[tab] ?? null;
  const repoName = project.repoPath.split("/").filter(Boolean).pop() ?? "";

  return (
    <aside className="gh-pane" aria-label="Pull requests">
      <header className="chat-header gh-header">
        {result?.ok && result.repoUrl ? (
          <a className="terminal-cwd gh-repo-link" href={pullsPageUrl(result.repoUrl)} target="_blank" rel="noreferrer" title="Open pull requests on GitHub">
            {repoName}
            <ExternalLink size={12} />
          </a>
        ) : (
          <span className="terminal-cwd gh-repo-link" title={project.repoPath}>
            {repoName}
          </span>
        )}
        <span className="chat-header-fill" />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load(true)} disabled={loading} title="Ask GitHub again">
          <RefreshCw size={14} className={loading ? "gh-spin" : undefined} />
        </button>
        <div {...filters} className="gh-segmented" role="radiogroup" aria-label="Which pull requests">
          {TABS.map((t) => (
            <button
              key={t.state}
              type="button"
              {...rovingItem}
              role="radio"
              aria-checked={tab === t.state}
              className="gh-segmented-item"
              title={t.title}
              onClick={() => setTab(t.state)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>
      <div {...pulls} tabIndex={-1} className="gh-body">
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
            {result.state === "merged"
              ? "None of your pull requests in this repository have been merged."
              : `No open pull requests for this repository's ${result.branches === 1 ? "branch" : `${result.branches} branches`}.`}
          </p>
        ) : (
          <>
            <ul className="gh-list">
              {result.pulls.map((pull) => (
                <PullRow key={pull.number} pull={pull} card={pull.cardNumber === null ? null : cardFor(pull.cardNumber)} onOpenCard={onOpenCard} />
              ))}
            </ul>
            {result.more && (
              <button
                type="button"
                className="btn btn-sm gh-more"
                onClick={() => setLimits((all) => ({ ...all, [tab]: all[tab] + PULLS_PAGE }))}
                disabled={loading}
              >
                {loading ? "Loading…" : "Show more"}
              </button>
            )}
          </>
        )}
      </div>
      {result?.ok && (
        <footer className="gh-footer">
          {result.pulls.length}
          {result.more ? "+" : ""} {result.state} · checked {timeAgo(result.fetchedAt)}
        </footer>
      )}
    </aside>
  );
}

/** A small icon for how a pull request's checks went; the tooltip gives the counts. Nothing when it has none. */
function ChecksIcon({ checks }: { checks: ChecksSummary }) {
  const tip = checksTooltip(checks);
  if (!tip) return null;
  const Icon = checks.state === "failing" ? CircleX : checks.state === "pending" ? CircleDot : CircleCheck;
  return (
    <span className={`gh-checks is-${checks.state}`} title={tip} aria-label={tip} role="img">
      <Icon size={13} />
    </span>
  );
}

function PullRow({ pull, card, onOpenCard }: { pull: PullRequest; card: { id: string; title: string } | null; onOpenCard: (cardId: string) => void }) {
  const merged = pull.state === "merged";
  const when = Date.parse((merged && pull.mergedAt) || pull.updatedAt);
  return (
    <li className="gh-pull">
      <span className={`gh-pull-icon${merged ? " is-merged" : pull.isDraft ? " is-draft" : ""}`} title={merged ? "Merged" : pull.isDraft ? "Draft" : "Open"}>
        {merged ? <GitMerge size={15} /> : pull.isDraft ? <GitPullRequestDraft size={15} /> : <GitPullRequest size={15} />}
      </span>
      <div className="gh-pull-main">
        <a {...rovingItem} className="gh-pull-title" href={pull.url} target="_blank" rel="noreferrer" title="Open on GitHub">
          {pull.title || "Untitled"} <span className="gh-pull-number">#{pull.number}</span>
        </a>
        <div className="gh-pull-meta">
          <ChecksIcon checks={pull.checks} />
          <span className="gh-branch" title={pull.branch === pull.headRefName ? pull.branch : `${pull.branch} (${pull.headRefName} on GitHub)`}>
            <GitBranch size={12} />
            {pull.branch}
          </span>
          {pull.baseRefName && <span>into {pull.baseRefName}</span>}
          {pull.author && <span>{pull.author}</span>}
          {Number.isFinite(when) && <span>{merged ? `merged ${timeAgo(when)}` : timeAgo(when)}</span>}
        </div>
        <div className="gh-pull-tags">
          {pull.isDraft && <span className="gh-tag">Draft</span>}
          {pull.review && !merged && <span className={`gh-tag gh-review is-${pull.review}`}>{REVIEW_LABEL[pull.review]}</span>}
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
