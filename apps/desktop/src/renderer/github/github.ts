import type { ChecksSummary, GithubProblem, PullRequest } from "../../ipc/github";

/** How a pull request's checks went, for the tooltip on its CI icon; null when it has none. */
export function checksTooltip(checks: ChecksSummary): string | null {
  const total = checks.passed + checks.failed + checks.pending;
  if (checks.state === "none" || total === 0) return null;
  if (checks.state === "passing") return total === 1 ? "1 check passed" : `All ${total} checks passed`;
  const counts = [
    checks.failed && `${checks.failed} failed`,
    checks.pending && `${checks.pending} running`,
    checks.passed && `${checks.passed} passed`,
  ].filter(Boolean);
  return `${checks.state === "failing" ? "Checks failing" : "Checks running"}: ${counts.join(", ")}`;
}

export const REVIEW_LABEL: Record<NonNullable<PullRequest["review"]>, string> = {
  approved: "Approved",
  changes: "Changes requested",
  required: "Review required",
};

/** What the user can do when the pane has nothing to show. */
export function problemHelp(problem: GithubProblem): string | null {
  switch (problem) {
    case "no-gh":
      return "Install it (brew install gh), then run gh auth login in a terminal. The app uses its sign-in and stores no token.";
    case "signed-out":
      return "Run gh auth login in a terminal, then try again. The app uses its sign-in and stores no token.";
    case "not-github":
      return "Pull requests show here for repositories with a remote on GitHub.";
    default:
      return null;
  }
}

/** The repository's pull requests page on GitHub. */
export function pullsPageUrl(repoUrl: string): string {
  return `${repoUrl.replace(/\/+$/, "")}/pulls`;
}
