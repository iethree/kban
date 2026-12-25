import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { slugify } from "@kban/shared/urls";
import { children, type ChildProcesses, type RunResult } from "./processes";

export type GitResult = RunResult;

/** Runs git in `cwd`. Never throws; callers check `ok`. Stopped (and refused) once the app quits. */
export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  return children.run("git", args, { cwd, timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

/**
 * `git status --porcelain` in `cwd`, without the optional index refresh. A plain status takes the
 * index lock to save fresh stat data, so a rebase or commit in the same worktree at that moment
 * fails (a sweep looks at every worktree while another card's landing rebases in its own).
 */
function gitStatus(cwd: string): Promise<GitResult> {
  return git(cwd, ["--no-optional-locks", "status", "--porcelain"]);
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

/**
 * Something in the repository that the app made for a card, or left in its worktrees folder:
 * - "card": a kban/<number>-<slug> branch, with its worktree when it's checked out;
 * - "stray": a git worktree in the app's folder that isn't on a card branch (detached, or on a
 *   branch the app didn't make);
 * - "folder": a folder in the app's folder that git doesn't know as a worktree.
 */
export interface Found extends Unlanded {
  kind: "card" | "stray" | "folder";
  path: string;
  /** Null for a detached stray or a folder. */
  branch: string | null;
  cardNumber: number | null;
  /** A git worktree at `path` (always false for a folder). */
  checkedOut: boolean;
  /** Checked out outside the app's worktrees folder (by the user): the app leaves it alone. */
  elsewhere?: boolean;
}

/** Work kept under refs/kban/archive/ when a worktree holding unlanded work was deleted. */
export interface Archived {
  ref: string;
  /** The branch or folder it came from, without kban/. */
  name: string;
  /** When it was archived. */
  at: number;
}

export const ARCHIVE_PREFIX = "refs/kban/archive/";

export const hasWork = (u: Unlanded) => u.commits > 0 || u.dirty;

export function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return a === b || real(a) === real(b);
}

function isEmpty(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** Whether `path` is in the folder `root` (not `root` itself), comparing real paths. */
function inside(path: string, root: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  for (const [p, r] of [[path, root], [real(path), real(root)]] as const) if (p.startsWith(r.endsWith("/") ? r : `${r}/`)) return true;
  return false;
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

  /** The folder the app's worktrees live in, inside the repository's .git folder. */
  async root(): Promise<string> {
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
   * Puts a card's worktree back where it was, for a worker picked up again after its worktree went
   * (its commit landed, or it was tidied), so the worker carries on in the folder it started in. The
   * card's branch is checked out again if it holds commits that haven't landed; otherwise it starts
   * again from `target` (by default the checked-out branch). A worktree still there is kept as it is.
   */
  async revive(path: string, branch: string, target?: string): Promise<Worktree> {
    const base = target ?? (await this.currentBranch());
    if (!base) throw new Error("The repository has no branch checked out (detached HEAD), so there's nowhere to land work.");
    const root = await this.root();
    if (!/^kban\/\d+-/.test(branch) || !samePath(resolve(path, ".."), root)) throw new Error(`${path} isn't one of the app's card worktrees.`);
    mkdirSync(root, { recursive: true });
    const leftover = (await this.leftovers(Number(/^kban\/(\d+)-/.exec(branch)![1]))).find((l) => l.branch === branch);
    if (leftover?.checkedOut) {
      if (!samePath(leftover.path, path)) throw new Error(`${branch} is checked out at ${leftover.path}.`);
      const work = await this.unlanded(leftover);
      return { path, branch, target: base, ...(hasWork(work) && { reused: work }) };
    }
    if (leftover) {
      const work = await this.unlanded(leftover);
      if (work.commits) {
        await must(this.repo, ["worktree", "add", path, branch]);
        return { path, branch, target: base, reused: work };
      }
    }
    // Nothing unlanded on the branch (or no branch): it starts again from the target's tip.
    await must(this.repo, ["worktree", "add", "-B", branch, path, base]);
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
    const status = w.checkedOut ? await gitStatus(w.path) : null;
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
   * Discards (as above) every card worktree for which `keep` is false, and tidies strays and
   * folders in the app's worktrees folder (see `tidy`) unless `keep` says otherwise (its card
   * number is null for those). Returns the ones that hold work that hasn't landed, which were kept.
   */
  async sweep(keep: (cardNumber: number | null, found: Found) => boolean): Promise<Found[]> {
    const kept: Found[] = [];
    for (const found of await this.inventory()) {
      if (keep(found.cardNumber, found)) continue;
      const work = await this.tidy(found);
      if (hasWork(work)) kept.push({ ...found, ...work });
    }
    return kept;
  }

  /**
   * Everything the app made in the repository: card branches and their worktrees (as `leftovers`),
   * and strays and folders in its worktrees folder that aren't a card's (see Found), each with
   * what it holds that hasn't landed.
   */
  async inventory(): Promise<Found[]> {
    const found: Found[] = [];
    const root = await this.root();
    for (const leftover of await this.leftovers()) {
      const elsewhere = leftover.checkedOut && !inside(leftover.path, root);
      found.push({ kind: "card", ...leftover, ...(await this.unlanded(leftover)), ...(elsewhere ? { elsewhere } : {}) });
    }
    const known: string[] = [];
    for (const entry of await this.list()) {
      known.push(entry.path);
      if (!inside(entry.path, root)) continue;
      if (entry.branch && found.some((f) => f.branch === entry.branch)) continue;
      found.push({ kind: "stray", path: entry.path, branch: entry.branch, cardNumber: null, checkedOut: true, ...(await this.strayWork(entry.path, entry.branch)) });
    }
    let names: string[] = [];
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {}
    for (const name of names) {
      const path = join(root, name);
      if (known.some((k) => samePath(k, path))) continue;
      // Uncommitted files git can't reach any more, unless the folder is empty.
      found.push({ kind: "folder", path, branch: null, cardNumber: null, checkedOut: false, commits: 0, dirty: !isEmpty(path) });
    }
    return found;
  }

  /** The repository's worktrees from `git worktree list`, after pruning ones whose folder is gone. */
  private async list(): Promise<{ path: string; branch: string | null }[]> {
    await git(this.repo, ["worktree", "prune"]);
    const entries: { path: string; branch: string | null }[] = [];
    for (const line of (await must(this.repo, ["worktree", "list", "--porcelain"])).split("\n")) {
      if (line.startsWith("worktree ")) entries.push({ path: line.slice("worktree ".length), branch: null });
      else if (line.startsWith("branch refs/heads/") && entries.length) entries.at(-1)!.branch = line.slice("branch refs/heads/".length);
    }
    return entries;
  }

  /** What a stray holds: uncommitted changes, and, when detached, commits no branch has. */
  private async strayWork(path: string, branch: string | null): Promise<Unlanded> {
    const status = await gitStatus(path);
    const count = branch ? null : await git(path, ["rev-list", "--count", "HEAD", "--not", "--branches"]);
    return { commits: count ? (count.ok ? Number(count.stdout) || 0 : 1) : 0, dirty: !status.ok || !!status.stdout };
  }

  /**
   * Removes what `f` is if nothing would be lost (see `discard` for card branches): a stray with
   * no uncommitted changes or commits of its own, an empty folder. Returns what was kept.
   */
  async tidy(f: Found): Promise<Unlanded> {
    if (f.elsewhere) return { commits: f.commits, dirty: f.dirty };
    if (f.kind === "card" && f.branch) return this.discard({ ...f, branch: f.branch });
    if (f.kind === "folder") {
      if (!isEmpty(f.path)) return { commits: 0, dirty: true };
      rmSync(f.path, { recursive: true, force: true });
      return { commits: 0, dirty: false };
    }
    const work = await this.strayWork(f.path, f.branch);
    if (hasWork(work)) return work;
    await git(this.repo, ["worktree", "remove", "--force", f.path]);
    await git(this.repo, ["worktree", "prune"]);
    return work;
  }

  /**
   * Deletes what `f` is even though it holds work that hasn't landed, keeping that work under
   * refs/kban/archive/<name>-<time> (uncommitted changes are committed there first), so it can be
   * got back until `pruneArchives` drops it. A folder git doesn't know goes to `trash`. Returns the
   * archive ref, or null when there was nothing to keep. Only for the user's explicit choice.
   */
  async deleteArchived(f: Found, now = Date.now(), trash: (path: string) => Promise<void> = async (p) => rmSync(p, { recursive: true, force: true })): Promise<string | null> {
    if (f.elsewhere) throw new Error(`${f.branch} is checked out at ${f.path}, outside the app's worktrees. Switch that checkout to another branch first.`);
    if (f.kind === "folder") {
      if (existsSync(f.path)) await trash(f.path);
      return null;
    }
    let tip: string | null = null;
    if (f.checkedOut && existsSync(f.path)) {
      const status = await gitStatus(f.path);
      if (status.stdout) {
        await must(f.path, ["add", "-A"]);
        const message = ["commit", "--no-verify", "--quiet", "-m", "kban: uncommitted changes, kept when the worktree was deleted"];
        // Without a git identity configured, as the app.
        if (!(await git(f.path, message)).ok) await must(f.path, ["-c", "user.name=kban", "-c", "user.email=kban@localhost", ...message]);
      }
      const head = await git(f.path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      if (head.ok) tip = head.stdout;
    } else if (f.branch) {
      tip = await must(this.repo, ["rev-parse", `refs/heads/${f.branch}`]);
    }
    // Kept only when no branch that stays has it, so landed work isn't archived as clutter.
    let ref: string | null = null;
    if (tip && Number(await must(this.repo, ["rev-list", "--count", tip, "--not", ...(f.kind === "card" && f.branch ? [`--exclude=${f.branch}`] : []), "--branches"]))) {
      const name = (f.branch ?? basename(f.path)).replace(/^kban\//, "").replace(/[^\w.-]+/g, "-");
      ref = `${ARCHIVE_PREFIX}${name}-${now}`;
      await must(this.repo, ["update-ref", ref, tip]);
    }
    if (f.checkedOut) {
      await git(this.repo, ["worktree", "remove", "--force", f.path]);
      await git(this.repo, ["worktree", "prune"]);
    }
    if (f.kind === "card" && f.branch) await git(this.repo, ["branch", "-D", f.branch]);
    return ref;
  }

  /** Work kept by `deleteArchived`, newest first. */
  async archives(): Promise<Archived[]> {
    const refs = (await must(this.repo, ["for-each-ref", "--format=%(refname)", ARCHIVE_PREFIX])).split("\n").filter(Boolean);
    return refs
      .map((ref) => {
        const m = /^(.*)-(\d+)$/.exec(ref.slice(ARCHIVE_PREFIX.length));
        return { ref, name: m?.[1] ?? ref.slice(ARCHIVE_PREFIX.length), at: Number(m?.[2] ?? 0) };
      })
      .sort((a, b) => b.at - a.at);
  }

  /** Drops archived work older than `maxAgeMs`. Returns the refs dropped. */
  async pruneArchives(maxAgeMs: number, now = Date.now()): Promise<string[]> {
    const dropped: string[] = [];
    for (const a of await this.archives()) {
      if (now - a.at <= maxAgeMs) continue;
      if ((await git(this.repo, ["update-ref", "-d", a.ref])).ok) dropped.push(a.ref);
    }
    return dropped;
  }

  /** Deletes the worktree and its branch, whatever is in them: only for work that has landed. */
  async remove(w: Worktree) {
    await git(this.repo, ["worktree", "remove", "--force", w.path]);
    await git(this.repo, ["worktree", "prune"]);
    await git(this.repo, ["branch", "-D", w.branch]);
  }
}

export type LandResult =
  | {
      ok: true;
      commit: string;
      /** The branch the commit landed on (the worktree's target). */
      target: string;
      /** How many commits landed; 0 if unknown (one that had landed already, with no journal record). */
      commits: number;
      pushed: boolean;
      pushError?: string;
      /** The commit had landed already, by a landing that the app quitting or crashing cut short. */
      alreadyLanded?: boolean;
    }
  | {
      ok: false;
      /** "interrupted": the app is quitting; the next start finishes or undoes the landing. */
      reason: "no-commit" | "conflict" | "dirty" | "tests" | "moved" | "error" | "interrupted";
      message: string;
      /** For a conflict: the files that conflict. */
      files?: string[];
      /**
       * The worker can put it right in its worktree (resolve a conflict, fix the tests, commit), so
       * the landing goes back to it rather than to the user.
       */
      forWorker?: boolean;
    };

export interface LandOptions {
  /** Shell command run in the worktree after the rebase; empty to skip. */
  testCommand?: string;
  push?: boolean;
}

/**
 * A landing under way, kept in the app's database so that one cut short (the app crashed or quit)
 * can be finished or undone on the next start.
 */
export interface LandingRecord {
  repo: string;
  branch: string;
  path: string;
  target: string;
  /** The branch's commit before the rebase. */
  startHead: string;
  /** How many commits were landing. */
  commits: number;
  /** Set just before `target` moves to this commit: once `target` has it, the work has landed. */
  commit: string | null;
  startedAt: number;
}

/** Where landings under way are kept (the app's database; see SessionStore). */
export interface LandingJournal {
  landings(repo?: string): LandingRecord[];
  saveLanding(record: LandingRecord): void;
  clearLanding(repo: string, branch: string): void;
}

/**
 * Lands workers' commits on the branch they started from, one at a time: rebase the worker's
 * branch onto the branch's current tip, run the tests, fast-forward the branch, remove the
 * worktree. Anything that would need a judgement call stops and says why instead.
 *
 * With a journal, each step is recorded, so a landing cut short is dealt with by `recover` on the
 * next start, and a worker that calls card_done again after a restart gets its landed commit
 * reported as landed.
 */
export class LandingQueue {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repo: string,
    private readonly runTests: (cwd: string, command: string) => Promise<{ ok: boolean; output: string }> = shellTests,
    private readonly journal: LandingJournal | null = null,
    private readonly processes: ChildProcesses = children,
    /** How many times a landing tries again when the branch moved while it ran, before giving up. */
    private readonly movedRetries = 2,
  ) {}

  land(w: Worktree, options: LandOptions = {}): Promise<LandResult> {
    return this.enqueue(() => this.landNow(w, options));
  }

  /**
   * Deals with landings in the journal that the app quitting or crashing cut short: one whose
   * commit reached the target is kept as landed (the worker's next card_done tidies up and reports
   * it); otherwise a rebase left half done is aborted, so the worktree is as the worker left it.
   * Landings queued after this wait for it.
   */
  recover(): Promise<void> {
    return this.enqueue(() => this.recoverNow());
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => {});
    return run;
  }

  private async recoverNow() {
    if (!this.journal) return;
    for (const r of this.journal.landings(this.repo)) {
      if (this.processes.stopped) return;
      if (!(await git(this.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${r.branch}`])).ok) {
        this.journal.clearLanding(this.repo, r.branch);
        continue;
      }
      if (r.commit && (await git(this.repo, ["merge-base", "--is-ancestor", r.commit, `refs/heads/${r.target}`])).ok) continue;
      // It didn't land. A finished rebase is kept (it holds the same work); one under way is undone.
      if (existsSync(r.path)) await git(r.path, ["rebase", "--abort"]);
      this.journal.clearLanding(this.repo, r.branch);
    }
  }

  private async landNow(w: Worktree, options: LandOptions): Promise<LandResult> {
    let result: LandResult;
    // Rebasing is the default: a branch that moved while landing (the user committed) is rebased onto again.
    for (let tries = 0; ; tries++) {
      try {
        result = await this.attempt(w, options);
      } catch (err) {
        result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
      }
      if (result.ok || result.reason !== "moved" || tries >= this.movedRetries || this.processes.stopped) break;
    }
    if (!result.ok && this.processes.stopped) {
      // Cut short by the app quitting: the record stays for `recover` on the next start.
      return { ok: false, reason: "interrupted", message: "The app quit while landing. It carries on when the app opens again." };
    }
    if (!result.ok) this.journal?.clearLanding(this.repo, w.branch);
    return result;
  }

  private record(w: Worktree, fields: Pick<LandingRecord, "startHead" | "commits" | "commit">) {
    this.journal?.saveLanding({ repo: this.repo, branch: w.branch, path: w.path, target: w.target, startedAt: Date.now(), ...fields });
  }

  private async attempt(w: Worktree, options: LandOptions): Promise<LandResult> {
    if (await rebaseUnderWay(w.path)) {
      return {
        ok: false,
        reason: "dirty",
        forWorker: true,
        message: "A rebase is under way in the worktree. Finish it (resolve the conflicts, git add, git rebase --continue) or undo it (git rebase --abort) first.",
      };
    }
    const status = await gitStatus(w.path);
    if (status.stdout) {
      return { ok: false, reason: "dirty", forWorker: true, message: "The worktree has uncommitted changes. Commit them (one commit for the card) first, or, if the card changes no files, remove them." };
    }
    const head = await must(w.path, ["rev-parse", "HEAD"]);
    const commits = Number(await must(w.path, ["rev-list", "--count", `${w.target}..HEAD`]));
    if (!commits) {
      // Nothing to land, or it landed already: the app quit or crashed after moving the target.
      const landed = await this.landedAlready(w, head);
      if (landed) return this.finish(w, head, landed.commits, options, true);
      return { ok: false, reason: "no-commit", forWorker: true, message: `There's no commit on ${w.branch} to land.` };
    }
    this.record(w, { startHead: head, commits, commit: null });

    const rebase = await git(w.path, ["rebase", w.target]);
    if (!rebase.ok) {
      if (this.processes.stopped) return { ok: false, reason: "error", message: rebase.stderr };
      const files = (await git(w.path, ["diff", "--name-only", "--diff-filter=U"])).stdout.split("\n").filter(Boolean);
      // The worktree goes back as the worker left it; the worker does the rebase itself, knowing the change.
      await git(w.path, ["rebase", "--abort"]);
      return {
        ok: false,
        reason: "conflict",
        files,
        forWorker: true,
        message: `Rebasing onto ${w.target} conflicts${files.length ? ` in ${files.join(", ")}` : ""}.`,
      };
    }

    if (options.testCommand?.trim()) {
      const tests = await this.runTests(w.path, options.testCommand);
      if (!tests.ok) return { ok: false, reason: "tests", forWorker: true, message: `The tests failed after rebasing onto ${w.target}:\n${tests.output.slice(-2000)}` };
    }

    const commit = await must(w.path, ["rev-parse", "HEAD"]);
    const changed = (await must(w.path, ["diff", "--name-only", `${w.target}..HEAD`])).split("\n").filter(Boolean);
    const checkedOut = await new Worktrees(this.repo).currentBranch();
    this.record(w, { startHead: head, commits, commit });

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
    return this.finish(w, commit, commits, options);
  }

  /** After the target has the commit: push if asked, remove the worktree, forget the landing. */
  private async finish(w: Worktree, commit: string, commits: number, options: LandOptions, alreadyLanded = false): Promise<LandResult> {
    let pushed = false;
    let pushError: string | undefined;
    if (options.push) {
      const push = await git(this.repo, ["push", "--quiet", "origin", w.target], 300_000);
      pushed = push.ok;
      if (!push.ok) pushError = push.stderr || push.stdout;
    }
    await new Worktrees(this.repo).remove(w);
    this.journal?.clearLanding(this.repo, w.branch);
    return { ok: true, commit, target: w.target, commits, pushed, ...(pushError ? { pushError } : {}), ...(alreadyLanded ? { alreadyLanded } : {}) };
  }

  /**
   * Whether the branch's HEAD, which the target already has, is work that landed rather than a
   * branch nobody committed on: the journal says this commit was landing, or the branch has moved
   * since it was made (its oldest reflog entry), e.g. a landing cut short before the journal existed.
   */
  private async landedAlready(w: Worktree, head: string): Promise<{ commits: number } | null> {
    const record = this.journal?.landings(this.repo).find((r) => r.branch === w.branch);
    if (record?.commit === head) return { commits: record.commits };
    const reflog = await git(this.repo, ["reflog", "show", "--format=%H", `refs/heads/${w.branch}`]);
    const start = reflog.ok ? reflog.stdout.split("\n").filter(Boolean).at(-1) : undefined;
    if (!start || start === head) return null;
    return { commits: record?.commits ?? 0 };
  }
}

/** Whether a rebase is under way (stopped at a conflict, or for editing) in the checkout at `cwd`. */
async function rebaseUnderWay(cwd: string): Promise<boolean> {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const r = await git(cwd, ["rev-parse", "--git-path", dir]);
    if (r.ok && existsSync(resolve(cwd, r.stdout))) return true;
  }
  return false;
}

function shellTests(cwd: string, command: string): Promise<{ ok: boolean; output: string }> {
  return children
    .run("/bin/sh", ["-c", command], { cwd, timeoutMs: 20 * 60_000, maxBuffer: 32 * 1024 * 1024 })
    .then((r) => ({ ok: r.ok, output: [r.stdout, r.stderr].filter(Boolean).join("\n") }));
}
