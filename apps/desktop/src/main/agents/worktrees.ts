import { execFile } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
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
  /** Set when `create` picked up an earlier run's worktree, which holds work that hasn't landed. */
  reused?: Unlanded;
}

/** What a card's worktree holds that would be lost if it were deleted. */
export interface Unlanded {
  /** Commits on the branch that no other local branch has. */
  commits: number;
  /** Uncommitted or untracked changes in the worktree. */
  dirty: boolean;
}

/** A card's worktree, or just its branch, left from an earlier run. */
export interface Leftover {
  cardNumber: number;
  branch: string;
  path: string;
  /** The branch is checked out at `path`; false when only the branch is left. */
  checkedOut: boolean;
}

const hasWork = (u: Unlanded) => u.commits > 0 || u.dirty;

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return a === b || real(a) === real(b);
}

/**
 * Worktrees for workers that run at the same time, so they never edit the same files on disk. They
 * live inside the repository's .git folder, so they don't show up in the main checkout.
 *
 * Nothing here deletes work that hasn't landed: a card started again picks up its old worktree, and
 * tidying up (`discard`) leaves a worktree with uncommitted changes, and a branch with commits no
 * other branch has, where they are.
 */
export class Worktrees {
  constructor(private readonly repo: string) {}

  /** The branch the main checkout has checked out, or null if HEAD is detached. */
  async currentBranch(): Promise<string | null> {
    const r = await git(this.repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return r.ok ? r.stdout : null;
  }

  private async root(): Promise<string> {
    const commonDir = resolve(this.repo, await must(this.repo, ["rev-parse", "--git-common-dir"]));
    return join(commonDir, "kban-worktrees");
  }

  /**
   * Starts a worktree for the card on a new branch from `target` (by default the checked-out
   * branch). If an earlier run on the card left work that hasn't landed, that worktree is picked up
   * again instead (checked out again if only its branch is left), with `reused` saying what it holds.
   */
  async create(cardNumber: number, title: string, target?: string): Promise<Worktree> {
    const base = target ?? (await this.currentBranch());
    if (!base) throw new Error("The repository has no branch checked out (detached HEAD), so there's nowhere to land work.");
    const root = await this.root();
    mkdirSync(root, { recursive: true });

    let reuse: { leftover: Leftover; work: Unlanded } | null = null;
    for (const leftover of await this.leftovers(cardNumber)) {
      const work = await this.unlanded(leftover);
      // Leftovers with nothing in them go; a second one with work (the card was renamed) stays put.
      if (!hasWork(work)) await this.discard(leftover);
      else if (!reuse) reuse = { leftover, work };
    }
    if (reuse) {
      const { leftover, work } = reuse;
      if (!leftover.checkedOut) await must(this.repo, ["worktree", "add", leftover.path, leftover.branch]);
      return { path: leftover.path, branch: leftover.branch, target: base, reused: work };
    }

    const name = `${cardNumber}-${slugify(title).slice(0, 40) || "card"}`;
    const branch = `kban/${name}`;
    const path = join(root, name);
    await must(this.repo, ["worktree", "add", "-b", branch, path, base]);
    return { path, branch, target: base };
  }

  /**
   * The kban/<number>-* branches in the repository, each with its worktree if it has one; only
   * card `cardNumber`'s if given.
   */
  async leftovers(cardNumber?: number): Promise<Leftover[]> {
    await git(this.repo, ["worktree", "prune"]);
    const checkedOut = new Map<string, string>();
    let path = "";
    for (const line of (await must(this.repo, ["worktree", "list", "--porcelain"])).split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line.startsWith("branch refs/heads/")) checkedOut.set(line.slice("branch refs/heads/".length), path);
    }
    const root = await this.root();
    const branches = (await must(this.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/kban/"])).split("\n").filter(Boolean);
    const found: Leftover[] = [];
    for (const branch of branches) {
      const n = /^kban\/(\d+)-/.exec(branch)?.[1];
      if (!n || (cardNumber !== undefined && Number(n) !== cardNumber)) continue;
      const at = checkedOut.get(branch);
      // Git lists real paths (/private/var/... for /var/...): keep the path as `create` makes it when it's the same place.
      const usual = join(root, branch.slice("kban/".length));
      found.push({ cardNumber: Number(n), branch, path: at === undefined || samePath(at, usual) ? usual : at, checkedOut: at !== undefined });
    }
    return found;
  }

  /** Whether the card has a leftover worktree or branch holding work that hasn't landed. */
  async hasUnlanded(cardNumber: number): Promise<boolean> {
    for (const leftover of await this.leftovers(cardNumber)) if (hasWork(await this.unlanded(leftover))) return true;
    return false;
  }

  /**
   * What a leftover holds that would be lost if it were deleted. A commit counts once another local
   * branch has it (it landed, or was merged by hand), so this doesn't depend on which branch is
   * checked out now.
   */
  async unlanded(w: Pick<Leftover, "path" | "branch" | "checkedOut">): Promise<Unlanded> {
    const name = w.branch.replace(/^refs\/heads\//, "");
    const count = await must(this.repo, ["rev-list", "--count", `refs/heads/${name}`, "--not", `--exclude=${name}`, "--branches"]);
    const status = w.checkedOut ? await git(w.path, ["status", "--porcelain"]) : null;
    // If git can't read the worktree's status, assume it holds something.
    return { commits: Number(count) || 0, dirty: !!status && (!status.ok || !!status.stdout) };
  }

  /**
   * Tidies up a card's worktree without losing anything: a worktree with uncommitted changes is left
   * as it is; otherwise it's removed, and its branch too unless it has commits no other branch has.
   * Returns what was kept.
   */
  async discard(w: Pick<Leftover, "path" | "branch" | "checkedOut">): Promise<Unlanded> {
    const work = await this.unlanded(w);
    if (work.dirty) return work;
    if (w.checkedOut) {
      // --force only for ignored files (node_modules and the like): it's clean otherwise.
      await git(this.repo, ["worktree", "remove", "--force", w.path]);
      await git(this.repo, ["worktree", "prune"]);
    }
    if (!work.commits) await git(this.repo, ["branch", "-D", w.branch]);
    return work;
  }

  /**
   * Discards (as above) every card worktree for which `keep(cardNumber)` is false. Returns the ones
   * that hold work that hasn't landed, which were kept.
   */
  async sweep(keep: (cardNumber: number) => boolean): Promise<(Leftover & Unlanded)[]> {
    const kept: (Leftover & Unlanded)[] = [];
    for (const leftover of await this.leftovers()) {
      if (keep(leftover.cardNumber)) continue;
      const work = await this.discard(leftover);
      if (hasWork(work)) kept.push({ ...leftover, ...work });
    }
    return kept;
  }

  /** Deletes the worktree and its branch, whatever is in them: only for work that has landed. */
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
