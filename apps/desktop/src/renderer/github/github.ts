import type { ChecksSummary, GithubProblem, PullRequest } from "../../ipc/github";

/** How a pull request's checks went, in a few words; null when it has none. */
export function checksLabel(checks: ChecksSummary): string | null {
  const total = checks.passed + checks.failed + checks.pending;
  if (checks.state === "none") return null;
  if (checks.state === "failing") return `${checks.failed} of ${total} ${total === 1 ? "check" : "checks"} failing`;
  if (checks.state === "pending") return `${checks.pending} of ${total} ${total === 1 ? "check" : "checks"} running`;
  return total === 1 ? "Check passed" : `${total} checks passed`;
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
