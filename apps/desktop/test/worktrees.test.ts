import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
