import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, LandingQueue, Worktrees } from "../src/main/agents/worktrees";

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
  expect(result).toMatchObject({ ok: true, commits: 1, pushed: false });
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
