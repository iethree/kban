import { expect, test } from "bun:test";
import { join } from "node:path";
import type { GithubApi, GithubResult } from "../src/ipc/github";
import {
  CACHE_MS,
  cardNumberOf,
  findGh,
  ghError,
  linkPulls,
  linkedPulls,
  localBranches,
  MIN_REFRESH_MS,
  registerGithub,
  summarizeChecks,
  toPullRequest,
  webUrl,
  type Run,
} from "../src/main/github";
import { checksLabel, problemHelp, pullsPageUrl } from "../src/renderer/github/github";
import { makeRepo, sh } from "./git-repo";

const realRun: Run = async (file, args, cwd) => {
  const proc = Bun.spawnSync([file, ...args], { cwd });
  if (proc.exitCode !== 0) throw Object.assign(new Error(`${file} failed`), { stderr: proc.stderr.toString() });
  return proc.stdout.toString();
};

test("local branches come with what they track, worktrees' branches included", async () => {
  const repo = makeRepo();
  sh(repo, "branch", "feature/x");
  sh(repo, "worktree", "add", "-q", "-b", "kban/7-thing", join(repo, ".git", "wt"));
  sh(repo, "config", "branch.feature/x.merge", "refs/heads/feature-x-upstream");
  sh(repo, "config", "branch.pr-12.merge", "refs/pull/12/head");
  sh(repo, "branch", "pr-12");
  const branches = await localBranches(repo, realRun);
  expect(branches.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "feature/x", merge: "refs/heads/feature-x-upstream" },
    { name: "kban/7-thing", merge: null },
    { name: "main", merge: null },
    { name: "pr-12", merge: "refs/pull/12/head" },
  ]);
});

test("pull requests link by branch name, tracked name, or gh pr checkout's refs/pull ref, and forks only by the last", () => {
  const branches = [
    { name: "main", merge: null },
    { name: "kban/7-thing", merge: null },
    { name: "local-name", merge: "refs/heads/remote-name" },
    { name: "contributor-fix", merge: "refs/pull/40/head" },
  ];
  const linked = linkPulls(
    [
      { number: 1, headRefName: "kban/7-thing", isCrossRepository: false },
      { number: 2, headRefName: "remote-name", isCrossRepository: false },
      { number: 3, headRefName: "main", isCrossRepository: true }, // a fork's main isn't ours
      { number: 40, headRefName: "fix", isCrossRepository: true },
      { number: 5, headRefName: "someone-elses", isCrossRepository: false },
    ],
    branches,
  );
  expect([...linked]).toEqual([
    [1, "kban/7-thing"],
    [2, "local-name"],
    [40, "contributor-fix"],
  ]);
});

test("checks are summarized from check runs and commit statuses", () => {
  expect(summarizeChecks(undefined)).toEqual({ state: "none", passed: 0, failed: 0, pending: 0 });
  expect(summarizeChecks([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", state: "SUCCESS" }]).state).toBe("passing");
  expect(summarizeChecks([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" }, { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }])).toEqual({
    state: "pending",
    passed: 1,
    failed: 0,
    pending: 1,
  });
  expect(summarizeChecks([{ __typename: "CheckRun", status: "IN_PROGRESS" }, { __typename: "StatusContext", state: "ERROR" }]).state).toBe("failing");
  expect(checksLabel({ state: "passing", passed: 1, failed: 0, pending: 0 })).toBe("Check passed");
  expect(checksLabel({ state: "failing", passed: 2, failed: 1, pending: 0 })).toBe("1 of 3 checks failing");
  expect(checksLabel({ state: "none", passed: 0, failed: 0, pending: 0 })).toBeNull();
});

test("a worker's branch names its card", () => {
  expect(cardNumberOf("kban/105-github-integration")).toBe(105);
  expect(cardNumberOf("kban/7")).toBe(7);
  expect(cardNumberOf("feature/kban/7-x")).toBeNull();
  expect(cardNumberOf("kban/abc")).toBeNull();
});

test("gh pr view's JSON becomes a pull request", () => {
  const pull = toPullRequest(
    {
      number: 3,
      title: "Fix it",
      url: "https://github.com/o/r/pull/3",
      headRefName: "kban/9-fix",
      baseRefName: "main",
      author: { login: "octo" },
      isDraft: true,
      reviewDecision: "CHANGES_REQUESTED",
      statusCheckRollup: [],
      updatedAt: "2026-12-01T00:00:00Z",
    },
    "kban/9-fix",
  );
  expect(pull).toEqual({
    number: 3,
    title: "Fix it",
    url: "https://github.com/o/r/pull/3",
    headRefName: "kban/9-fix",
    baseRefName: "main",
    branch: "kban/9-fix",
    cardNumber: 9,
    author: "octo",
    isDraft: true,
    review: "changes",
    checks: { state: "none", passed: 0, failed: 0, pending: 0 },
    updatedAt: "2026-12-01T00:00:00Z",
  });
  expect(toPullRequest({ number: 4, url: "u", reviewDecision: "" }, "b")?.review).toBeNull();
  expect(toPullRequest({ title: "no number" }, "b")).toBeNull();
});

test("gh's failures say what to do", () => {
  expect(ghError(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" })).problem).toBe("no-gh");
  expect(ghError({ stderr: "To get started with GitHub CLI, please run:  gh auth login" }).problem).toBe("signed-out");
  expect(ghError({ stderr: "no git remotes found" }).problem).toBe("not-github");
  expect(ghError({ stderr: "none of the git remotes configured for this repository point to a known GitHub host" }).problem).toBe("not-github");
  const other = ghError({ stderr: "\nHTTP 502: Bad gateway\n" });
  expect(other.problem).toBe("failed");
  expect(other.message).toBe("GitHub CLI: HTTP 502: Bad gateway");
  expect(problemHelp("signed-out")).toContain("gh auth login");
  expect(problemHelp("failed")).toBeNull();
});

test("gh is found on PATH or where Homebrew puts it", () => {
  expect(findGh("/a:/b", (p) => p === "/b/gh")).toBe("/b/gh");
  expect(findGh("/a", (p) => p === "/opt/homebrew/bin/gh")).toBe("/opt/homebrew/bin/gh");
  expect(findGh("/a", () => false)).toBeNull();
});

/** A fake `gh` over a real repository: answers pr list and pr view from `pulls`, counting calls. */
function fakeGh(pulls: Record<string, unknown>[], calls: string[][] = []): Run {
  return async (file, args, cwd) => {
    if (file === "git") return realRun(file, args, cwd);
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(pulls.map(({ number, headRefName, isCrossRepository }) => ({ number, headRefName, isCrossRepository })));
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify(pulls.find((p) => String(p.number) === args[2]));
    if (args[0] === "repo" && args[1] === "view") return JSON.stringify({ url: "https://github.com/o/r" });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
}

const PULLS = [
  { number: 1, headRefName: "kban/7-thing", isCrossRepository: false, title: "Older", url: "https://github.com/o/r/pull/1", updatedAt: "2026-11-01T00:00:00Z" },
  { number: 2, headRefName: "main", isCrossRepository: true, title: "Fork", url: "https://github.com/o/r/pull/2", updatedAt: "2026-12-01T00:00:00Z" },
  { number: 3, headRefName: "elsewhere", isCrossRepository: false, title: "Not here", url: "https://github.com/o/r/pull/3", updatedAt: "2026-12-01T00:00:00Z" },
  { number: 4, headRefName: "feature", isCrossRepository: false, title: "Newer", url: "https://github.com/o/r/pull/4", updatedAt: "2026-12-02T00:00:00Z" },
];

test("only the linked pull requests are read in full, newest first", async () => {
  const repo = makeRepo();
  sh(repo, "branch", "kban/7-thing");
  sh(repo, "branch", "feature");
  const calls: string[][] = [];
  const result = await linkedPulls(repo, "gh", fakeGh(PULLS, calls));
  expect(result.branches).toBe(3);
  expect(result.pulls.map((p) => [p.number, p.branch, p.cardNumber])).toEqual([
    [4, "feature", null],
    [1, "kban/7-thing", 7],
  ]);
  expect(result.repoUrl).toBe("https://github.com/o/r");
  expect(calls.filter((c) => c[0] === "pr" && c[1] === "view").map((c) => c[2]).sort()).toEqual(["1", "4"]);
  // The app only reads: no gh call creates, edits or merges anything.
  expect(calls.every((c) => (c[0] === "pr" && (c[1] === "list" || c[1] === "view")) || (c[0] === "repo" && c[1] === "view"))).toBe(true);
});

test("the pull requests still show when gh can't name the repository's page", async () => {
  const repo = makeRepo();
  sh(repo, "branch", "feature");
  const base = fakeGh(PULLS);
  const failing: Run = (file, args, cwd) => (args[0] === "repo" ? Promise.reject(new Error("HTTP 502")) : base(file, args, cwd));
  const result = await linkedPulls(repo, "gh", failing);
  expect(result.repoUrl).toBeNull();
  expect(result.pulls.map((p) => p.number)).toEqual([4]);
});

test("the repository link goes to its pull requests page, and only to the web", () => {
  expect(webUrl("https://github.com/o/r/")).toBe("https://github.com/o/r");
  expect(webUrl("https://ghe.example.com/o/r")).toBe("https://ghe.example.com/o/r");
  expect(webUrl("file:///etc/passwd")).toBeNull();
  expect(webUrl(undefined)).toBeNull();
  expect(pullsPageUrl("https://github.com/o/r")).toBe("https://github.com/o/r/pulls");
  expect(pullsPageUrl("https://github.com/o/r/")).toBe("https://github.com/o/r/pulls");
});

function registered(opts: { run: Run; repo: string | null; gh?: string | null; now: () => number }) {
  let pulls: ((projectId: string, refresh?: boolean) => Promise<GithubResult>) | null = null;
  registerGithub({
    handle: ((channel: keyof GithubApi, fn: typeof pulls) => {
      if (channel === "github:pulls") pulls = fn;
    }) as Parameters<typeof registerGithub>[0]["handle"],
    repoPath: () => opts.repo,
    run: opts.run,
    locateGh: () => (opts.gh === undefined ? "gh" : opts.gh),
    now: opts.now,
  });
  return pulls!;
}

test("answers are kept a minute, and a refresh waits a few seconds after the last ask", async () => {
  const repo = makeRepo();
  sh(repo, "branch", "feature");
  const calls: string[][] = [];
  let t = 1_000_000;
  const pulls = registered({ run: fakeGh(PULLS, calls), repo, now: () => t });
  const lists = () => calls.filter((c) => c[1] === "list").length;

  const first = await pulls("p1");
  expect(first.ok && first.pulls.map((p) => p.number)).toEqual([4]);
  await pulls("p1");
  expect(lists()).toBe(1);
  t += MIN_REFRESH_MS - 1;
  await pulls("p1", true);
  expect(lists()).toBe(1);
  t += 1;
  await pulls("p1", true);
  expect(lists()).toBe(2);
  t += CACHE_MS - 1;
  await pulls("p1");
  expect(lists()).toBe(2);
  t += 1;
  await pulls("p1");
  expect(lists()).toBe(3);
});

test("problems come back as results, and aren't kept", async () => {
  const repo = makeRepo();
  let signedIn = false;
  const run: Run = async (file, args, cwd) => {
    if (file === "git") return realRun(file, args, cwd);
    if (!signedIn) throw Object.assign(new Error("Command failed: gh pr list"), { stderr: "To get started with GitHub CLI, please run:  gh auth login" });
    return "[]";
  };
  const pulls = registered({ run, repo, now: () => 0 });
  expect(await pulls("p1")).toEqual({ ok: false, problem: "signed-out", error: "The GitHub CLI isn't signed in." });
  signedIn = true;
  await Bun.sleep(0);
  expect(await pulls("p1")).toEqual({ ok: true, pulls: [], branches: 1, repoUrl: null, fetchedAt: 0 });

  expect(await registered({ run, repo: null, now: () => 0 })("p1")).toMatchObject({ ok: false, problem: "no-project" });
  expect(await registered({ run, repo, gh: null, now: () => 0 })("p1")).toMatchObject({ ok: false, problem: "no-gh" });
});
