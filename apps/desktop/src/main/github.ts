import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { ChecksSummary, GithubApi, GithubProblem, GithubResult, PullRequest } from "../ipc/github";

/**
 * The GitHub pane's data: the open pull requests for the branches in a project's repository. It asks
 * GitHub through the user's `gh` CLI, so it uses their existing sign-in; the app stores no token.
 */

/** Runs a program and resolves with its stdout; rejects with an error carrying `code` and `stderr`. */
export type Run = (file: string, args: string[], cwd: string) => Promise<string>;

/** How long an answer is reused before GitHub is asked again. */
export const CACHE_MS = 60_000;
/** A refresh the user asks for still waits this long after the last one. */
export const MIN_REFRESH_MS = 10_000;
/** Open pull requests read to find the linked ones. */
export const LIST_LIMIT = 1000;
/** Linked pull requests read in full; more than this are left out. */
export const MAX_LINKED = 50;
const DETAIL_CONCURRENCY = 4;

const defaultRun: Run = (file, args, cwd) =>
  new Promise((resolve, reject) =>
    execFile(
      file,
      args,
      {
        cwd,
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
        // Never stop to ask anything, and no update notices or colour in the output.
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_PAGER: "", GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr: String(stderr) })) : resolve(String(stdout))),
    ),
  );

const isExecutable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** `gh` on PATH, or where Homebrew puts it, since an app opened from the Finder has a short PATH. */
export function findGh(pathVar: string, canRun: (path: string) => boolean = isExecutable): string | null {
  const dirs = [...pathVar.split(delimiter).filter(Boolean), "/opt/homebrew/bin", "/usr/local/bin"];
  return [...new Set(dirs.map((dir) => join(dir, "gh")))].find(canRun) ?? null;
}

/** A local branch and the branch it pulls from (`branch.<name>.merge`), if any. */
export interface LocalBranch {
  name: string;
  merge: string | null;
}

/** The repository's local branches, worktrees' included, with what each tracks. */
export async function localBranches(repo: string, run: Run): Promise<LocalBranch[]> {
  const names = (await run("git", ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], repo)).split("\n").filter(Boolean);
  // Exits 1 when no branch tracks anything.
  const config = await run("git", ["config", "--get-regexp", "^branch\\..*\\.merge$"], repo).catch(() => "");
  const merges = new Map<string, string>();
  for (const line of config.split("\n")) {
    const match = /^branch\.(.+)\.merge\s+(\S+)$/.exec(line.trim());
    if (match) merges.set(match[1]!, match[2]!);
  }
  return names.map((name) => ({ name, merge: merges.get(name) ?? null }));
}

/** An open pull request as the first, short listing gives it. */
export interface ListedPull {
  number: number;
  headRefName: string;
  isCrossRepository: boolean;
}

/**
 * Which local branch each pull request is for. A branch `gh pr checkout` made tracks refs/pull/<n>/head,
 * which names its pull request. Otherwise a pull request from this repository (not a fork) matches a
 * branch with the same name, or one that tracks a branch with that name. A fork's pull requests only
 * match the first way, so a fork's `main` isn't taken for the local `main`.
 */
export function linkPulls(pulls: readonly ListedPull[], branches: readonly LocalBranch[]): Map<number, string> {
  const byNumber = new Map<number, string>();
  const byName = new Map<string, string>();
  for (const branch of branches) {
    const pull = branch.merge && /^refs\/pull\/(\d+)\/head$/.exec(branch.merge);
    if (pull) {
      byNumber.set(Number(pull[1]), branch.name);
      continue;
    }
    if (!byName.has(branch.name)) byName.set(branch.name, branch.name);
    const tracked = branch.merge?.startsWith("refs/heads/") ? branch.merge.slice("refs/heads/".length) : null;
    if (tracked && !byName.has(tracked)) byName.set(tracked, branch.name);
  }
  const linked = new Map<number, string>();
  for (const pull of pulls) {
    const branch = byNumber.get(pull.number) ?? (pull.isCrossRepository ? undefined : byName.get(pull.headRefName));
    if (branch) linked.set(pull.number, branch);
  }
  return linked;
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** Counts a pull request's checks (CheckRuns and commit statuses) as passed, failed or still running. */
export function summarizeChecks(rollup: unknown): ChecksSummary {
  const summary: ChecksSummary = { state: "none", passed: 0, failed: 0, pending: 0 };
  if (!Array.isArray(rollup)) return summary;
  for (const raw of rollup) {
    if (!raw || typeof raw !== "object") continue;
    const check = raw as { __typename?: string; status?: string; conclusion?: string; state?: string };
    const result = check.__typename === "StatusContext" ? check.state : check.status === "COMPLETED" ? check.conclusion : null;
    if (result && PASSED.has(result)) summary.passed++;
    else if (result && FAILED.has(result)) summary.failed++;
    else summary.pending++;
  }
  summary.state = summary.failed ? "failing" : summary.pending ? "pending" : summary.passed ? "passing" : "none";
  return summary;
}

const REVIEW: Record<string, PullRequest["review"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes", REVIEW_REQUIRED: "required" };

/** The card a worker's branch (kban/<number>-<slug>) is for. */
export function cardNumberOf(branch: string): number | null {
  const match = /^kban\/(\d+)(?:-|$)/.exec(branch);
  return match ? Number(match[1]) : null;
}

/** A pull request from `gh pr view --json`, linked to `branch`. */
export function toPullRequest(raw: unknown, branch: string): PullRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.number !== "number" || typeof r.url !== "string") return null;
  const author = r.author && typeof r.author === "object" ? (r.author as { login?: unknown }).login : null;
  return {
    number: r.number,
    title: typeof r.title === "string" ? r.title : "",
    url: r.url,
    headRefName: typeof r.headRefName === "string" ? r.headRefName : branch,
    baseRefName: typeof r.baseRefName === "string" ? r.baseRefName : "",
    branch,
    cardNumber: cardNumberOf(branch),
    author: typeof author === "string" ? author : "",
    isDraft: r.isDraft === true,
    review: (typeof r.reviewDecision === "string" && REVIEW[r.reviewDecision]) || null,
    checks: summarizeChecks(r.statusCheckRollup),
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
  };
}

export class GithubError extends Error {
  constructor(
    readonly problem: GithubProblem,
    message: string,
  ) {
    super(message);
  }
}

/** What went wrong running `gh`, in words the pane can show. */
export function ghError(err: unknown): GithubError {
  if (err instanceof GithubError) return err;
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
  if (e?.code === "ENOENT") return new GithubError("no-gh", "The GitHub CLI (gh) isn't installed.");
  const text = `${typeof e?.stderr === "string" ? e.stderr : ""}\n${typeof e?.message === "string" ? e.message : ""}`;
  if (/gh auth login|not logged in|authentication|HTTP 401|bad credentials/i.test(text)) {
    return new GithubError("signed-out", "The GitHub CLI isn't signed in.");
  }
  if (/no git remotes|none of the git remotes|not a git repository|could not determine (the )?(base )?repo/i.test(text)) {
    return new GithubError("not-github", "This repository has no GitHub remote.");
  }
  const line = text.split("\n").map((l) => l.trim()).find(Boolean);
  return new GithubError("failed", line ? `GitHub CLI: ${line}` : "The GitHub CLI failed.");
}

const LIST_FIELDS = "number,headRefName,isCrossRepository";
const VIEW_FIELDS = "number,title,url,headRefName,baseRefName,author,isDraft,reviewDecision,statusCheckRollup,updatedAt";

/** Maps `items` through `fn`, `limit` at a time. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  return out;
}

/**
 * The open pull requests linked to the repository's local branches, newest update first. Lists the
 * open pull requests briefly, then reads only the linked ones in full, so a busy repository costs
 * little.
 */
export async function linkedPulls(
  repo: string,
  gh: string,
  run: Run,
): Promise<{ pulls: PullRequest[]; branches: number; repoUrl: string | null }> {
  const branches = await localBranches(repo, run).catch(() => {
    throw new GithubError("not-github", "The project's folder isn't a git repository.");
  });
  // Asked alongside the list; the pane only loses its link to GitHub if this fails.
  const repoUrl = run(gh, ["repo", "view", "--json", "url"], repo)
    .then((out) => webUrl((JSON.parse(out) as { url?: unknown } | null)?.url))
    .catch(() => null);
  let listed: ListedPull[];
  try {
    const out = await run(gh, ["pr", "list", "--state", "open", "--limit", String(LIST_LIMIT), "--json", LIST_FIELDS], repo);
    listed = (JSON.parse(out) as unknown[]).filter(
      (p): p is ListedPull => !!p && typeof (p as ListedPull).number === "number" && typeof (p as ListedPull).headRefName === "string",
    );
  } catch (err) {
    throw err instanceof SyntaxError ? new GithubError("failed", "The GitHub CLI's answer couldn't be read.") : ghError(err);
  }
  const linked = [...linkPulls(listed, branches)].slice(0, MAX_LINKED);
  const pulls = await mapLimit(linked, DETAIL_CONCURRENCY, async ([number, branch]) => {
    try {
      return toPullRequest(JSON.parse(await run(gh, ["pr", "view", String(number), "--json", VIEW_FIELDS], repo)), branch);
    } catch (err) {
      if (err instanceof SyntaxError) return null;
      throw ghError(err);
    }
  });
  return {
    pulls: pulls.filter((p): p is PullRequest => !!p).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number),
    branches: branches.length,
    repoUrl: await repoUrl,
  };
}

/** `url` if it's a web address, without a trailing slash; null otherwise. */
export function webUrl(url: unknown): string | null {
  return typeof url === "string" && /^https?:\/\/[^\s]+$/.test(url) ? url.replace(/\/+$/, "") : null;
}

type Handle = <C extends keyof GithubApi>(channel: C, fn: (...args: Parameters<GithubApi[C]>) => Promise<ReturnType<GithubApi[C]>>) => void;

/**
 * Registers the GitHub pane's call. Each project's answer is kept for CACHE_MS, and a refresh waits
 * MIN_REFRESH_MS after the last ask, so an open pane stays well inside GitHub's rate limits.
 */
export function registerGithub({
  handle,
  repoPath,
  run = defaultRun,
  locateGh = () => findGh(process.env.PATH ?? ""),
  now = Date.now,
}: {
  handle: Handle;
  repoPath: (projectId: string) => string | null;
  run?: Run;
  locateGh?: () => string | null;
  now?: () => number;
}) {
  const cache = new Map<string, { at: number; repo: string; result: Promise<GithubResult> }>();
  const fetch = async (repo: string): Promise<GithubResult> => {
    const gh = locateGh();
    if (!gh) return { ok: false, problem: "no-gh", error: "The GitHub CLI (gh) isn't installed." };
    try {
      return { ok: true, ...(await linkedPulls(repo, gh, run)), fetchedAt: now() };
    } catch (err) {
      const e = ghError(err);
      if (e.problem === "failed") console.error(err);
      return { ok: false, problem: e.problem, error: e.message };
    }
  };
  handle("github:pulls", async (projectId, refresh) => {
    const repo = repoPath(projectId);
    if (repo === null) return { ok: false, problem: "no-project", error: "That project isn't in the app." };
    const hit = cache.get(projectId);
    const age = hit ? now() - hit.at : Infinity;
    if (hit && hit.repo === repo && age < (refresh ? MIN_REFRESH_MS : CACHE_MS)) return hit.result;
    const result = fetch(repo);
    cache.set(projectId, { at: now(), repo, result });
    // A failure isn't kept: the user may fix it (install gh, sign in) and try again straight away.
    void result.then((r) => {
      if (!r.ok && cache.get(projectId)?.result === result) cache.delete(projectId);
    });
    return result;
  });
}
