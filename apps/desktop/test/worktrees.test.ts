import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../src/main/db";
import { ChildProcesses } from "../src/main/agents/processes";
import { SessionStore } from "../src/main/agents/store";
import { git, LandingQueue, Worktrees, type Worktree } from "../src/main/agents/worktrees";

// Hermetic git: no user config, a fixed identity.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function sh(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "kban-wt-"));
  dirs.push(dir);
  sh(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "b.txt"), "bee\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "start");
  return dir;
}

function commitIn(dir: string, file: string, content: string, message: string) {
  writeFileSync(join(dir, file), content);
  sh(dir, "add", file);
  sh(dir, "commit", "-qm", message);
}

test("creates a worktree on kban/<n>-<slug> from the checked-out branch, hidden in .git", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(12, "Fix the Login loop!");
  expect(w).toMatchObject({ branch: "kban/12-fix-the-login-loop", target: "main" });
  expect(w.path).toContain(join(".git", "kban-worktrees"));
  expect(readFileSync(join(w.path, "a.txt"), "utf8")).toBe("one\n");
  expect(sh(dir, "status", "--porcelain")).toBe("");

  // Creating it again (e.g. a retry) replaces the leftover.
  const again = await new Worktrees(dir).create(12, "Fix the Login loop!");
  expect(again.path).toBe(w.path);
});

test("lands a commit: rebases onto the moved branch, fast-forwards it, removes the worktree", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(1, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  // Meanwhile the branch moved on, in another file.
  commitIn(dir, "b.txt", "bee\nsea\n", "other work");
  // And the user has unrelated edits in their checkout.
  writeFileSync(join(dir, "notes.md"), "draft");

  const result = await new LandingQueue(dir).land(w);
  expect(result).toMatchObject({ ok: true, target: "main", commits: 1, pushed: false });
  expect(sh(dir, "log", "--format=%s", "-3").split("\n")).toEqual(["card work", "other work", "start"]);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\ntwo\n");
  expect(existsSync(w.path)).toBe(false);
  expect(sh(dir, "branch", "--list", "kban/*")).toBe("");
  expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("draft");
});

test("a conflict stops the landing and leaves everything as it was", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(2, "Card");
  commitIn(w.path, "a.txt", "mine\n", "card work");
  commitIn(dir, "a.txt", "theirs\n", "other work");
  const before = sh(dir, "rev-parse", "main");

  const result = await new LandingQueue(dir).land(w);
  expect(result).toMatchObject({ ok: false, reason: "conflict", message: expect.stringContaining("a.txt") });
  expect(sh(dir, "rev-parse", "main")).toBe(before);
  expect(existsSync(w.path)).toBe(true);
  expect((await git(w.path, ["status", "--porcelain"])).stdout).toBe("");
});

test("refuses when the user has uncommitted edits in the same files", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(3, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  writeFileSync(join(dir, "a.txt"), "my edit\n");
  const result = await new LandingQueue(dir).land(w);
  expect(result).toMatchObject({ ok: false, reason: "dirty", message: expect.stringContaining("a.txt") });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("my edit\n");
});

test("refuses with nothing committed, or uncommitted work in the worktree", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(4, "Card");
  expect(await new LandingQueue(dir).land(w)).toMatchObject({ ok: false, reason: "no-commit" });
  writeFileSync(join(w.path, "a.txt"), "half done\n");
  expect(await new LandingQueue(dir).land(w)).toMatchObject({ ok: false, reason: "dirty" });
});

test("runs the tests after rebasing and stops if they fail", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(5, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  const before = sh(dir, "rev-parse", "main");
  const failing = new LandingQueue(dir, async () => ({ ok: false, output: "1 fail" }));
  expect(await failing.land(w, { testCommand: "bun test" })).toMatchObject({ ok: false, reason: "tests", message: expect.stringContaining("1 fail") });
  expect(sh(dir, "rev-parse", "main")).toBe(before);

  const passing = new LandingQueue(dir, async (cwd, cmd) => ({ ok: cwd === w.path && cmd === "bun test", output: "" }));
  expect(await passing.land(w, { testCommand: "bun test" })).toMatchObject({ ok: true });
});

test("lands on a branch that isn't checked out any more, and lands queued workers one at a time", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w1 = await trees.create(6, "One");
  const w2 = await trees.create(7, "Two");
  commitIn(w1.path, "a.txt", "one\nfrom w1\n", "w1");
  commitIn(w2.path, "b.txt", "bee\nfrom w2\n", "w2");
  sh(dir, "switch", "-q", "-c", "elsewhere");

  const queue = new LandingQueue(dir);
  const [r1, r2] = await Promise.all([queue.land(w1), queue.land(w2)]);
  expect(r1.ok && r2.ok).toBe(true);
  expect(sh(dir, "log", "--format=%s", "main", "-3").split("\n")).toEqual(["w2", "w1", "start"]);
  expect(sh(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("elsewhere");
});

test("pushes when asked, and reports a failed push without undoing the landing", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(8, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  const result = await new LandingQueue(dir).land(w, { push: true });
  expect(result).toMatchObject({ ok: true, pushed: false, pushError: expect.any(String) });
  expect(sh(dir, "log", "--format=%s", "-1")).toBe("card work");
});

test("starting a card again picks up a commit that didn't land, and uncommitted edits", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w = await trees.create(9, "Card");
  commitIn(w.path, "a.txt", "one\nunlanded\n", "card work");
  writeFileSync(join(w.path, "b.txt"), "half done\n");
  const commit = sh(w.path, "rev-parse", "HEAD");

  const again = await trees.create(9, "Card");
  expect(again).toMatchObject({ path: w.path, branch: w.branch, target: "main", reused: { commits: 1, dirty: true } });
  expect(sh(again.path, "rev-parse", "HEAD")).toBe(commit);
  expect(readFileSync(join(again.path, "b.txt"), "utf8")).toBe("half done\n");

  // It still lands from there.
  sh(again.path, "commit", "-qam", "more");
  expect(await new LandingQueue(dir).land(again)).toMatchObject({ ok: true, commits: 2 });
});

test("a branch left without its worktree is checked out again, even after the card is renamed", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w = await trees.create(10, "Old title");
  commitIn(w.path, "a.txt", "one\nunlanded\n", "card work");
  sh(dir, "worktree", "remove", w.path);

  expect(await trees.hasUnlanded(10)).toBe(true);
  const again = await trees.create(10, "New title");
  expect(again).toMatchObject({ path: w.path, branch: "kban/10-old-title", reused: { commits: 1, dirty: false } });
  expect(readFileSync(join(again.path, "a.txt"), "utf8")).toBe("one\nunlanded\n");
});

test("a leftover with nothing unlanded is replaced, including one whose commit is on another branch", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w = await trees.create(11, "Card");
  commitIn(w.path, "a.txt", "one\nmerged\n", "card work");
  sh(dir, "merge", "-q", "--ff-only", w.branch);
  expect(await trees.hasUnlanded(11)).toBe(false);

  const again = await trees.create(11, "Card");
  expect(again.reused).toBeUndefined();
  expect(sh(again.path, "rev-parse", "HEAD")).toBe(sh(dir, "rev-parse", "main"));
});

test("discard keeps a dirty worktree, and a branch with unlanded commits", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const [dirty, committed, empty] = [await trees.create(13, "Dirty"), await trees.create(14, "Committed"), await trees.create(15, "Empty")];
  writeFileSync(join(dirty.path, "new.txt"), "draft\n");
  commitIn(committed.path, "a.txt", "one\ncommitted\n", "card work");
  // Ignored files (dependencies, builds) don't count as work.
  writeFileSync(join(dir, ".git", "info", "exclude"), "node_modules/\n");
  mkdirSync(join(empty.path, "node_modules"));

  expect(await trees.discard({ ...dirty, checkedOut: true })).toEqual({ commits: 0, dirty: true });
  expect(existsSync(join(dirty.path, "new.txt"))).toBe(true);

  expect(await trees.discard({ ...committed, checkedOut: true })).toEqual({ commits: 1, dirty: false });
  expect(existsSync(committed.path)).toBe(false);
  expect(sh(dir, "branch", "--list", committed.branch)).toContain(committed.branch);

  expect(await trees.discard({ ...empty, checkedOut: true })).toEqual({ commits: 0, dirty: false });
  expect(existsSync(empty.path)).toBe(false);
  expect(sh(dir, "branch", "--list", empty.branch)).toBe("");
});

test("sweep tidies the cards it's told to, keeping unlanded work", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const open = await trees.create(16, "Open");
  const finished = await trees.create(17, "Finished");
  const unlanded = await trees.create(18, "Unlanded");
  commitIn(unlanded.path, "a.txt", "one\nunlanded\n", "card work");

  const kept = await trees.sweep((n) => n === 16);
  expect(kept).toEqual([expect.objectContaining({ cardNumber: 18, branch: unlanded.branch, commits: 1, dirty: false })]);
  expect(existsSync(open.path)).toBe(true);
  expect(existsSync(finished.path)).toBe(false);
  expect(sh(dir, "branch", "--list", "kban/*").split("\n").map((b) => b.replace(/^[*+ ]+/, ""))).toEqual([open.branch, unlanded.branch]);
});

/** The app's database, where landings under way are kept. */
function journal() {
  const db = new Database(":memory:");
  migrate(db);
  return new SessionStore(db);
}

/** A worktree with one commit, on a main that moved on meanwhile (in another file). */
async function committed(dir: string, n: number) {
  const w = await new Worktrees(dir).create(n, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  commitIn(dir, "b.txt", "bee\nsea\n", "other work");
  return w;
}

/** What a landing leaves when the app dies after fast-forwarding main, before removing the worktree. */
function landedThenCrashed(dir: string, w: Worktree) {
  sh(w.path, "rebase", "-q", "main");
  const head = sh(w.path, "rev-parse", "HEAD");
  sh(dir, "merge", "--ff-only", "-q", head);
  return head;
}

test("a commit that landed before a crash counts as landed when card_done is called again", async () => {
  const dir = repo();
  const store = journal();
  const w = await committed(dir, 20);
  const head = landedThenCrashed(dir, w);
  store.saveLanding({ repo: dir, branch: w.branch, path: w.path, target: "main", startHead: head, commits: 1, commit: head, startedAt: 1 });

  const result = await new LandingQueue(dir, undefined, store).land(w);
  expect(result).toMatchObject({ ok: true, commit: head, commits: 1, alreadyLanded: true });
  expect(existsSync(w.path)).toBe(false);
  expect(sh(dir, "branch", "--list", "kban/*")).toBe("");
  expect(store.landings()).toEqual([]);
});

test("a landed commit with no journal record (the branch moved since it was made) counts as landed", async () => {
  const dir = repo();
  const w = await committed(dir, 21);
  const head = landedThenCrashed(dir, w);
  expect(await new LandingQueue(dir).land(w)).toMatchObject({ ok: true, commit: head, alreadyLanded: true });
  expect(existsSync(w.path)).toBe(false);
});

test("a branch nobody committed on is still 'no commit', even after main moved on", async () => {
  const dir = repo();
  const store = journal();
  const w = await new Worktrees(dir).create(22, "Card");
  commitIn(dir, "b.txt", "bee\nsea\n", "other work");
  expect(await new LandingQueue(dir, undefined, store).land(w)).toMatchObject({ ok: false, reason: "no-commit" });
  expect(existsSync(w.path)).toBe(true);
});

test("a landing is recorded while it runs and forgotten once it ends, landed or not", async () => {
  const dir = repo();
  const store = journal();
  const w = await committed(dir, 23);
  const seen: unknown[] = [];
  const failing = new LandingQueue(dir, async () => (seen.push(...store.landings()), { ok: false, output: "1 fail" }), store);
  expect(await failing.land(w, { testCommand: "bun test" })).toMatchObject({ ok: false, reason: "tests" });
  expect(seen).toEqual([expect.objectContaining({ repo: dir, branch: w.branch, commits: 1, commit: null })]);
  expect(store.landings()).toEqual([]);

  expect(await new LandingQueue(dir, undefined, store).land(w)).toMatchObject({ ok: true });
  expect(store.landings()).toEqual([]);
});

test("a landing cut short by the app quitting keeps its record for the next start", async () => {
  const dir = repo();
  const store = journal();
  const w = await committed(dir, 24);
  const processes = new ChildProcesses();
  const quitting = new LandingQueue(
    dir,
    async () => {
      await processes.stopAll();
      return { ok: false, output: "killed" };
    },
    store,
    processes,
  );
  expect(await quitting.land(w, { testCommand: "bun test" })).toMatchObject({ ok: false, reason: "interrupted" });
  expect(store.landings()).toHaveLength(1);
});

test("on start, a rebase left half done is undone, so the worktree is as the worker left it", async () => {
  const dir = repo();
  const store = journal();
  const w = await new Worktrees(dir).create(25, "Card");
  commitIn(w.path, "a.txt", "mine\n", "card work");
  commitIn(dir, "a.txt", "theirs\n", "other work");
  const head = sh(w.path, "rev-parse", "HEAD");
  // The app died mid-rebase (here: a conflict it would have aborted).
  expect(spawnSync("git", ["rebase", "main"], { cwd: w.path }).status).not.toBe(0);
  store.saveLanding({ repo: dir, branch: w.branch, path: w.path, target: "main", startHead: head, commits: 1, commit: null, startedAt: 1 });

  await new LandingQueue(dir, undefined, store).recover();
  expect(sh(w.path, "status", "--porcelain")).toBe("");
  expect(sh(w.path, "rev-parse", "HEAD")).toBe(head);
  expect(store.landings()).toEqual([]);
});

test("on start, a landing that reached the target is kept; others, and ones whose branch is gone, are forgotten", async () => {
  const dir = repo();
  const store = journal();
  const landed = await committed(dir, 26);
  const landedHead = landedThenCrashed(dir, landed);
  const notYet = await new Worktrees(dir).create(27, "Card");
  commitIn(notYet.path, "c.txt", "see\n", "not landed");
  const notYetHead = sh(notYet.path, "rev-parse", "HEAD");
  const record = (w: Worktree, commit: string) => ({ repo: dir, branch: w.branch, path: w.path, target: "main", startHead: commit, commits: 1, commit, startedAt: 1 });
  store.saveLanding(record(landed, landedHead));
  store.saveLanding(record(notYet, notYetHead));
  store.saveLanding({ ...record(notYet, notYetHead), branch: "kban/28-gone" });

  await new LandingQueue(dir, undefined, store).recover();
  expect(store.landings().map((r) => r.branch)).toEqual([landed.branch]);
  expect(sh(dir, "rev-parse", "main")).toBe(landedHead);
  expect(sh(notYet.path, "rev-parse", "HEAD")).toBe(notYetHead);
});

test("inventory finds card worktrees and branches, strays and folders in the app's folder", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const card = await trees.create(30, "Card");
  const branchOnly = await trees.create(31, "Branch only");
  commitIn(branchOnly.path, "a.txt", "one\nmore\n", "card work");
  sh(dir, "worktree", "remove", branchOnly.path);
  const root = await trees.root();
  sh(dir, "worktree", "add", "-q", "--detach", join(root, "detached"), "main");
  sh(dir, "worktree", "add", "-q", "-b", "mine", join(root, "on-mine"), "main");
  mkdirSync(join(root, "empty"));
  mkdirSync(join(root, "lost"));
  writeFileSync(join(root, "lost", "notes.txt"), "draft\n");

  const found = await trees.inventory();
  const by = (path: string) => found.find((f) => f.path.endsWith(path));
  expect(by(card.path.split("/").pop()!)).toMatchObject({ kind: "card", cardNumber: 30, checkedOut: true, commits: 0, dirty: false });
  expect(found.find((f) => f.branch === branchOnly.branch)).toMatchObject({ kind: "card", cardNumber: 31, checkedOut: false, commits: 1 });
  expect(by("detached")).toMatchObject({ kind: "stray", branch: null, checkedOut: true, commits: 0, dirty: false });
  expect(by("on-mine")).toMatchObject({ kind: "stray", branch: "mine", checkedOut: true });
  expect(by("empty")).toMatchObject({ kind: "folder", dirty: false });
  expect(by("lost")).toMatchObject({ kind: "folder", dirty: true });
  expect(found).toHaveLength(6);

  // A sweep that keeps the cards tidies what holds nothing: the strays and the empty folder.
  const kept = await trees.sweep((n) => n !== null);
  expect(kept.map((f) => f.path.split("/").pop())).toEqual(["lost"]);
  expect(existsSync(join(root, "detached"))).toBe(false);
  expect(existsSync(join(root, "on-mine"))).toBe(false);
  expect(sh(dir, "branch", "--list", "mine")).toContain("mine");
  expect(existsSync(join(root, "empty"))).toBe(false);
  expect(readFileSync(join(root, "lost", "notes.txt"), "utf8")).toBe("draft\n");
  expect(existsSync(card.path)).toBe(true);
});

test("looking at worktrees never locks or rewrites their index, so a landing's rebase there can't collide with it", async () => {
  // The sweep after one card lands runs while the next card's landing rebases in its worktree. A
  // plain `git status` refreshes the index under index.lock, and the rebase fails if it finds the lock.
  const dir = repo();
  const trees = new Worktrees(dir);
  const card = await trees.create(32, "Card");
  const root = await trees.root();
  sh(dir, "worktree", "add", "-q", "--detach", join(root, "detached"), "main");
  // Files whose timestamps changed but not their contents: status would write fresh stat data.
  const later = new Date(Date.now() + 60_000);
  for (const path of [card.path, join(root, "detached")]) utimesSync(join(path, "a.txt"), later, later);
  const index = (path: string) => readFileSync(sh(path, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  const before = [index(card.path), index(join(root, "detached"))];

  const found = await trees.inventory();
  expect(found.find((f) => f.path === card.path)).toMatchObject({ kind: "card", dirty: false });
  expect(found.find((f) => f.path.endsWith("detached"))).toMatchObject({ kind: "stray", dirty: false });
  expect([index(card.path), index(join(root, "detached"))]).toEqual(before);
});

test("tidy keeps a stray with uncommitted changes, or commits on no branch", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const root = await trees.root();
  mkdirSync(root, { recursive: true });
  sh(dir, "worktree", "add", "-q", "--detach", join(root, "committed"), "main");
  commitIn(join(root, "committed"), "a.txt", "one\ndetached\n", "detached work");
  sh(dir, "worktree", "add", "-q", "--detach", join(root, "dirty"), "main");
  writeFileSync(join(root, "dirty", "new.txt"), "x\n");

  const found = await trees.inventory();
  expect(found.map((f) => [f.path.split("/").pop(), f.commits, f.dirty])).toEqual([
    ["committed", 1, false],
    ["dirty", 0, true],
  ]);
  for (const f of found) await trees.tidy(f);
  expect(existsSync(join(root, "committed"))).toBe(true);
  expect(existsSync(join(root, "dirty", "new.txt"))).toBe(true);
});

test("deleting a worktree with unlanded work archives its commits and uncommitted changes first", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w = await trees.create(40, "Abandoned");
  commitIn(w.path, "a.txt", "one\nabandoned\n", "abandoned work");
  writeFileSync(join(w.path, "draft.txt"), "draft\n");
  const [found] = await trees.inventory();
  expect(found).toMatchObject({ commits: 1, dirty: true });

  const ref = await trees.deleteArchived(found!, 1_700_000_000_000);
  expect(ref).toBe("refs/kban/archive/40-abandoned-1700000000000");
  expect(existsSync(w.path)).toBe(false);
  expect(sh(dir, "branch", "--list", "kban/*")).toBe("");
  expect(sh(dir, "log", "--format=%s", "-2", ref!).split("\n")).toEqual(["kban: uncommitted changes, kept when the worktree was deleted", "abandoned work"]);
  expect(sh(dir, "show", `${ref}:draft.txt`)).toBe("draft");
  expect(await trees.archives()).toEqual([{ ref: ref!, name: "40-abandoned", at: 1_700_000_000_000 }]);
  expect(sh(dir, "status", "--porcelain")).toBe("");
});

test("deleting work that some branch has keeps no archive; a branch with no worktree is archived too", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const landed = await trees.create(41, "Landed");
  commitIn(landed.path, "a.txt", "one\nlanded\n", "landed work");
  sh(dir, "merge", "-q", "--ff-only", landed.branch);
  const alone = await trees.create(42, "Alone");
  commitIn(alone.path, "b.txt", "bee\nalone\n", "alone work");
  sh(dir, "worktree", "remove", alone.path);

  const found = await trees.inventory();
  expect(await trees.deleteArchived(found.find((f) => f.cardNumber === 41)!)).toBeNull();
  const ref = await trees.deleteArchived(found.find((f) => f.cardNumber === 42)!, 5);
  expect(ref).toBe("refs/kban/archive/42-alone-5");
  expect(sh(dir, "log", "--format=%s", "-1", ref!)).toBe("alone work");
  expect(sh(dir, "branch", "--list", "kban/*")).toBe("");
});

test("deleting a folder git doesn't know moves it to the trash", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const root = await trees.root();
  mkdirSync(join(root, "lost"), { recursive: true });
  writeFileSync(join(root, "lost", "notes.txt"), "draft\n");
  const trashed: string[] = [];
  const [found] = await trees.inventory();
  expect(await trees.deleteArchived(found!, 1, async (p) => void trashed.push(p))).toBeNull();
  expect(trashed).toEqual([found!.path]);
});

test("archived work is pruned once it's older than the limit", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const head = sh(dir, "rev-parse", "HEAD");
  sh(dir, "update-ref", "refs/kban/archive/1-old-1000", head);
  sh(dir, "update-ref", "refs/kban/archive/2-new-9000", head);
  expect(await trees.pruneArchives(5000, 10_000)).toEqual(["refs/kban/archive/1-old-1000"]);
  expect((await trees.archives()).map((a) => a.name)).toEqual(["2-new"]);
});

test("a card branch the user checked out elsewhere is left alone", async () => {
  const dir = repo();
  const trees = new Worktrees(dir);
  const w = await trees.create(43, "Elsewhere");
  sh(dir, "worktree", "remove", w.path);
  const mine = `${dir}-mine`;
  dirs.push(mine);
  sh(dir, "worktree", "add", "-q", mine, w.branch);

  const [found] = await trees.inventory();
  expect(found).toMatchObject({ kind: "card", elsewhere: true, commits: 0, dirty: false });
  await trees.sweep(() => false);
  expect(existsSync(mine)).toBe(true);
  await expect(trees.deleteArchived(found!)).rejects.toThrow("outside the app's worktrees");
});

test("the app's records of worktrees: made, last used, landed, forgotten", () => {
  let now = 100;
  const db = new Database(":memory:");
  migrate(db);
  const store = new SessionStore(db, () => now);
  const w = { repo: "/r", branch: "kban/1-a", projectId: "p1", cardId: "c1", cardNumber: 1, path: "/r/.git/kban-worktrees/1-a", target: "main" };
  store.trackWorktree(w);
  now = 200;
  store.touchWorktree("/r", "kban/1-a");
  expect(store.trackedWorktrees("/r")).toEqual([{ ...w, createdAt: 100, lastUsedAt: 200, landedAt: null, landedCommit: null }]);
  now = 300;
  store.worktreeLanded("/r", "kban/1-a", "abc");
  expect(store.trackedWorktrees()[0]).toMatchObject({ createdAt: 100, lastUsedAt: 300, landedAt: 300, landedCommit: "abc" });
  // Picked up again for another run: it's no longer landed, and keeps when it was made.
  now = 400;
  store.trackWorktree(w);
  expect(store.trackedWorktrees()[0]).toMatchObject({ createdAt: 100, lastUsedAt: 400, landedAt: null });
  store.forgetWorktree("/r", "kban/1-a");
  expect(store.trackedWorktrees()).toEqual([]);
});

test("a conflict names the files for the worker, which rebases its own branch; landing again goes through", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(20, "Card");
  commitIn(w.path, "a.txt", "mine\n", "card work");
  commitIn(dir, "a.txt", "theirs\n", "other work");

  const queue = new LandingQueue(dir);
  expect(await queue.land(w)).toMatchObject({ ok: false, reason: "conflict", files: ["a.txt"], forWorker: true });

  // The worker rebases in its worktree and resolves the conflict, keeping both sides.
  spawnSync("git", ["rebase", "main"], { cwd: w.path });
  writeFileSync(join(w.path, "a.txt"), "theirs\nmine\n");
  sh(w.path, "add", "a.txt");
  spawnSync("git", ["-c", "core.editor=true", "rebase", "--continue"], { cwd: w.path });

  expect(await queue.land(w)).toMatchObject({ ok: true, commits: 1 });
  expect(sh(dir, "log", "--format=%s", "-3").split("\n")).toEqual(["card work", "other work", "start"]);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("theirs\nmine\n");
});

test("a rebase left under way in the worktree goes back to the worker to finish", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(21, "Card");
  commitIn(w.path, "a.txt", "mine\n", "card work");
  commitIn(dir, "a.txt", "theirs\n", "other work");
  spawnSync("git", ["rebase", "main"], { cwd: w.path });
  const before = sh(dir, "rev-parse", "main");

  const result = await new LandingQueue(dir).land(w);
  expect(result).toMatchObject({ ok: false, reason: "dirty", forWorker: true, message: expect.stringContaining("git rebase --continue") });
  expect(sh(dir, "rev-parse", "main")).toBe(before);
  // The worker's rebase is left as it was, for it to finish.
  expect(existsSync(join(sh(w.path, "rev-parse", "--absolute-git-dir"), "rebase-merge"))).toBe(true);
});

test("a branch that moves while landing is rebased onto again; one that keeps moving gives up", async () => {
  const dir = repo();
  const w = await new Worktrees(dir).create(22, "Card");
  commitIn(w.path, "a.txt", "one\ntwo\n", "card work");
  // The user commits while the tests run, after the rebase: the fast-forward fails, and the landing rebases again.
  let runs = 0;
  const queue = new LandingQueue(dir, async () => {
    if (runs++ === 0) commitIn(dir, "b.txt", "bee\nsea\n", "user work");
    return { ok: true, output: "" };
  });
  expect(await queue.land(w, { testCommand: "bun test" })).toMatchObject({ ok: true, commits: 1 });
  expect(runs).toBe(2);
  expect(sh(dir, "log", "--format=%s", "-3").split("\n")).toEqual(["card work", "user work", "start"]);

  const w2 = await new Worktrees(dir).create(23, "Card");
  commitIn(w2.path, "c.txt", "c\n", "more card work");
  let n = 0;
  const busy = new LandingQueue(dir, async () => {
    commitIn(dir, "b.txt", `moved ${n++}\n`, "user work");
    return { ok: true, output: "" };
  });
  expect(await busy.land(w2, { testCommand: "bun test" })).toMatchObject({ ok: false, reason: "moved" });
  expect(n).toBe(3);
});
