/**
 * The GitHub pane's part of the IPC contract (see contract.ts): the main process asks GitHub, through
 * the user's own `gh` sign-in, for the open pull requests whose branches are in the project's
 * repository. Read-only: the app never pushes or opens pull requests from here.
 */

export type ChecksState = "passing" | "failing" | "pending" | "none";

export interface ChecksSummary {
  state: ChecksState;
  passed: number;
  failed: number;
  pending: number;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  /** The pull request's branch on GitHub. */
  headRefName: string;
  baseRefName: string;
  /** The local branch it's linked to. */
  branch: string;
  /** The card the branch is for, from a worker's kban/<number>-… branch name; null for other branches. */
  cardNumber: number | null;
  author: string;
  isDraft: boolean;
  /** GitHub's review decision; null when the repository doesn't ask for reviews. */
  review: "approved" | "changes" | "required" | null;
  checks: ChecksSummary;
  /** ISO time of the last update. */
  updatedAt: string;
}

/** Why there's nothing to show: the pane says what the user can do about it. */
export type GithubProblem = "no-project" | "no-gh" | "signed-out" | "not-github" | "failed";

export type GithubResult =
  | {
      ok: true;
      pulls: PullRequest[];
      branches: number;
      /** The repository's page on GitHub, the one gh lists pull requests from; null if gh didn't say. */
      repoUrl: string | null;
      fetchedAt: number;
    }
  | { ok: false; problem: GithubProblem; error: string };

export interface GithubApi {
  /**
   * The open pull requests linked to the repository's local branches, newest update first. Answers
   * are kept for a minute; `refresh` asks GitHub again, at most every few seconds.
   */
  "github:pulls": (projectId: string, refresh?: boolean) => GithubResult;
}

export const GITHUB_CHANNELS = ["github:pulls"] as const satisfies readonly (keyof GithubApi)[];
