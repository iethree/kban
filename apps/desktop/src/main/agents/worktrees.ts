import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { slugify } from "@kban/shared/urls";

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Runs git in `cwd`. Never throws; callers check `ok`. */
export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      done({ ok: !err, stdout: String(stdout).trim(), stderr: String(stderr).trim() }),
    );
  });
}

async function must(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

export interface Worktree {
  path: string;
  /** The worker's temporary branch, kban/<number>-<slug>. */
  branch: string;
  /** Where the work lands: the branch the main checkout had checked out. */
  target: string;
}

/**
 * Worktrees for workers that run at the same time, so they never edit the same files on disk. They
 * live inside the repository's .git folder, so they don't show up in the main checkout.
 */
export class Worktrees {
  constructor(private readonly repo: string) {}

  /** The branch the main checkout has checked out, or null if HEAD is detached. */
  async currentBranch(): Promise<string | null> {
    const r = await git(this.repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return r.ok ? r.stdout : null;
  }

  async create(cardNumber: number, title: string, target?: string): Promise<Worktree> {
    const base = target ?? (await this.currentBranch());
    if (!base) throw new Error("The repository has no branch checked out (detached HEAD), so there's nowhere to land work.");
    const name = `${cardNumber}-${slugify(title).slice(0, 40) || "card"}`;
    const branch = `kban/${name}`;
    const commonDir = resolve(this.repo, await must(this.repo, ["rev-parse", "--git-common-dir"]));
    const root = join(commonDir, "kban-worktrees");
    mkdirSync(root, { recursive: true });
    const path = join(root, name);
    // A leftover from an earlier run of the same card goes first.
    await this.remove({ path, branch, target: base });
    await must(this.repo, ["worktree", "add", "-b", branch, path, base]);
    return { path, branch, target: base };
  }

  async remove(w: Worktree) {
    await git(this.repo, ["worktree", "remove", "--force", w.path]);
    await git(this.repo, ["worktree", "prune"]);
    await git(this.repo, ["branch", "-D", w.branch]);
  }
}

export type LandResult =
  | { ok: true; commit: string; commits: number; pushed: boolean; pushError?: string }
  | { ok: false; reason: "no-commit" | "conflict" | "dirty" | "tests" | "moved" | "error"; message: string };

export interface LandOptions {
  /** Shell command run in the worktree after the rebase; empty to skip. */
  testCommand?: string;
  push?: boolean;
}

/**
 * Lands workers' commits on the branch they started from, one at a time: rebase the worker's
 * branch onto the branch's current tip, run the tests, fast-forward the branch, remove the
 * worktree. Anything that would need a judgement call stops and says why instead.
 */
export class LandingQueue {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repo: string,
    private readonly runTests: (cwd: string, command: string) => Promise<{ ok: boolean; output: string }> = shellTests,
  ) {}

  land(w: Worktree, options: LandOptions = {}): Promise<LandResult> {
    const run = this.tail.then(() => this.landNow(w, options));
    this.tail = run.catch(() => {});
    return run;
  }

  private async landNow(w: Worktree, options: LandOptions): Promise<LandResult> {
    try {
      const status = await git(w.path, ["status", "--porcelain"]);
      if (status.stdout) {
        return { ok: false, reason: "dirty", message: "The worktree has uncommitted changes. Commit them (one commit for the card) first." };
      }
      const commits = Number(await must(w.path, ["rev-list", "--count", `${w.target}..HEAD`]));
      if (!commits) return { ok: false, reason: "no-commit", message: `There's no commit on ${w.branch} to land.` };

      const rebase = await git(w.path, ["rebase", w.target]);
      if (!rebase.ok) {
        const conflicted = (await git(w.path, ["diff", "--name-only", "--diff-filter=U"])).stdout;
        await git(w.path, ["rebase", "--abort"]);
        return {
          ok: false,
          reason: "conflict",
          message: `Rebasing onto ${w.target} conflicts${conflicted ? ` in ${conflicted.split("\n").join(", ")}` : ""}.`,
        };
      }

      if (options.testCommand?.trim()) {
        const tests = await this.runTests(w.path, options.testCommand);
        if (!tests.ok) return { ok: false, reason: "tests", message: `The tests failed after rebasing:\n${tests.output.slice(-2000)}` };
      }

      const commit = await must(w.path, ["rev-parse", "HEAD"]);
      const changed = (await must(w.path, ["diff", "--name-only", `${w.target}..HEAD`])).split("\n").filter(Boolean);
      const checkedOut = await new Worktrees(this.repo).currentBranch();

      if (checkedOut === w.target) {
        // The user's checkout moves too, so refuse if they have edits in the same files.
        const dirty = [
          ...(await must(this.repo, ["diff", "--name-only", "HEAD"])).split("\n"),
          ...(await must(this.repo, ["ls-files", "--others", "--exclude-standard"])).split("\n"),
        ].filter(Boolean);
        const overlap = changed.filter((f) => dirty.includes(f));
        if (overlap.length) {
          return { ok: false, reason: "dirty", message: `You have uncommitted changes in ${overlap.join(", ")}, which this card also changes.` };
        }
        const ff = await git(this.repo, ["merge", "--ff-only", "--quiet", commit]);
        if (!ff.ok) return { ok: false, reason: "moved", message: `Couldn't fast-forward ${w.target}: ${ff.stderr}` };
      } else {
        // The branch isn't checked out (the user switched): move it only if nobody else did.
        const tip = await must(this.repo, ["rev-parse", w.target]);
        const isAncestor = (await git(this.repo, ["merge-base", "--is-ancestor", tip, commit])).ok;
        if (!isAncestor) return { ok: false, reason: "moved", message: `${w.target} moved while landing. Try again.` };
        await must(this.repo, ["update-ref", `refs/heads/${w.target}`, commit, tip]);
      }

      let pushed = false;
      let pushError: string | undefined;
      if (options.push) {
        const push = await git(this.repo, ["push", "--quiet", "origin", w.target], 300_000);
        pushed = push.ok;
        if (!push.ok) pushError = push.stderr || push.stdout;
      }
      await new Worktrees(this.repo).remove(w);
      return { ok: true, commit, commits, pushed, ...(pushError ? { pushError } : {}) };
    } catch (err) {
      return { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
    }
  }
}

function shellTests(cwd: string, command: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    execFile("/bin/sh", ["-c", command], { cwd, timeout: 20 * 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      done({ ok: !err, output: `${stdout}${stderr}` }),
    );
  });
}
