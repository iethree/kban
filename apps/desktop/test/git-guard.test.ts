import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockPushEnv, checkToolUse, gitProbe, parseShell, refersTo, type GitGuard, type GuardProbe } from "../src/main/agents/git-guard";

/** The repository lives at /repo, with `main` checked out there; /tmp/other is another repository. */
const probe: GuardProbe = {
  sameRepo: async (dir) => dir === "/repo" || dir.startsWith("/repo/"),
  currentBranch: async () => "main",
};
const WORKTREE: GitGuard = { root: "/repo/.git/kban-worktrees/7-fix", base: "main", worktree: true, allowPush: false };
const MAIN: GitGuard = { root: "/repo", base: null, worktree: false, allowPush: false };
const MAIN_PUSHES: GitGuard = { ...MAIN, allowPush: true };

const check = (command: string, guard = WORKTREE, cwd = guard.root) => checkToolUse("Bash", { command }, cwd, guard, probe);

async function expectDenied(guard: GitGuard, commands: string[]) {
  for (const command of commands) {
    const reason = await check(command, guard);
    if (!reason) throw new Error(`allowed, but should be denied: ${command}`);
    expect(reason).toStartWith("Blocked by the kban app: ");
  }
}

async function expectAllowed(guard: GitGuard, commands: string[]) {
  for (const command of commands) {
    const reason = await check(command, guard);
    if (reason) throw new Error(`denied, but should be allowed: ${command}\n${reason}`);
  }
}

describe("a worker in its own worktree", () => {
  test("can't push, however the push is written", async () => {
    await expectDenied(WORKTREE, [
      "git push",
      "git push origin HEAD",
      "git push --force",
      "git push -f origin kban/7-fix",
      "git push --force-with-lease origin HEAD:main",
      "git -C /repo push",
      "git -C ../../.. push origin main",
      "/usr/bin/git push",
      "\\git push",
      "cd /repo && git push",
      "git status; git push",
      "git commit -m x && git push",
      "FOO=1 git push",
      "env FOO=1 git push",
      "nice -n 5 git push",
      "echo origin | xargs git push",
      "sh -c 'git push'",
      'bash -lc "cd /repo; git push origin main"',
      "eval 'git push'",
      "echo $(git push)",
      'echo "$(git push)"',
      "echo `git push`",
      "bash <<'EOF'\ngit push\nEOF",
      "git subtree push --prefix x origin y",
      "git send-pack origin main",
      "jj git push",
      "git rebase -x 'git push' main",
    ]);
  });

  test("can't hide a push behind an alias or git's config", async () => {
    await expectDenied(WORKTREE, [
      "git -c alias.p=push p",
      "git -c 'alias.p=!git push' p",
      "git p",
      "git config alias.p push",
      "git config --global alias.p '!git push'",
      "git config core.hooksPath hooks",
      "git config remote.origin.pushurl git@example.com:x.git",
      "GIT_CONFIG_COUNT=0 git status",
      "unset GIT_CONFIG_COUNT",
      "git $cmd origin",
    ]);
  });

  test("can't use gh to push or merge", async () => {
    await expectDenied(WORKTREE, [
      "gh pr merge 12",
      "gh pr merge 12 --squash --admin",
      "gh -R acme/app pr merge 1",
      "gh pr create --fill",
      "gh pr update-branch 12",
      "gh repo sync",
      "gh release create v1",
      "gh api -X POST repos/acme/app/merges",
      "gh api --method=PATCH repos/acme/app/git/refs/heads/main -f sha=abc",
      "gh api repos/acme/app/git/refs -f ref=refs/heads/x -f sha=abc",
      "gh alias set pm 'pr merge'",
      "gh pm 12",
    ]);
  });

  test("can't move, rename, delete or check out the base branch", async () => {
    await expectDenied(WORKTREE, [
      "git branch -f main HEAD",
      "git branch -D main",
      "git branch -M main",
      "git branch -m main old-main",
      "git branch main",
      "git branch -f $BRANCH HEAD",
      "git update-ref refs/heads/main HEAD",
      "git update-ref --stdin",
      "git symbolic-ref HEAD refs/heads/main",
      "git checkout main",
      "git checkout -B main",
      "git checkout --ignore-other-worktrees main",
      "git switch main",
      "git switch -C main",
      "git rebase HEAD main",
      "git rebase --onto main HEAD~1 main",
      "git fetch origin main:main",
      "git fetch . HEAD:refs/heads/main",
      "git fetch origin +main:main",
      "git pull origin main:main",
      "git worktree add ../x main",
      "git filter-branch --all",
    ]);
  });

  test("can't change the main checkout (or another worktree) from its own", async () => {
    await expectDenied(WORKTREE, [
      "git -C /repo commit -m x",
      "git -C /repo reset --hard HEAD~1",
      "git -C ../../.. checkout -b x",
      "cd /repo && git commit -am x",
      "cd /repo/src && git add . && git commit -m x",
      "cd /repo/.git/kban-worktrees/9-other && git commit -m x",
      "GIT_DIR=/repo/.git git commit -m x",
      "git --git-dir=/repo/.git update-ref HEAD abc",
      "cd $HOME_REPO && git commit -m x",
    ]);
  });

  test("can't write into a .git folder", async () => {
    await expectDenied(WORKTREE, [
      "echo abc > /repo/.git/refs/heads/main",
      "echo abc >> ../../refs/heads/main",
      "cp pre-push /repo/.git/hooks/pre-push",
      "rm -rf /repo/.git/refs",
      "printf x | tee /repo/.git/HEAD",
    ]);
    expect(await checkToolUse("Write", { file_path: "/repo/.git/HEAD", content: "x" }, WORKTREE.root, WORKTREE, probe)).toContain(".git");
    expect(await checkToolUse("Edit", { file_path: "../../config" }, WORKTREE.root, WORKTREE, probe)).toContain(".git");
    expect(await checkToolUse("Write", { file_path: "/repo/.git/kban-worktrees/7-fix/src/a.ts", content: "x" }, WORKTREE.root, WORKTREE, probe)).toBeNull();
    expect(await checkToolUse("Write", { file_path: "src/a.ts", content: "x" }, WORKTREE.root, WORKTREE, probe)).toBeNull();
  });

  test("can do its ordinary work", async () => {
    await expectAllowed(WORKTREE, [
      "git status",
      "git add -A && git commit -m 'Block git push in agents'",
      'git commit -m "Block git push and git reset on main"',
      "git commit -F - <<'EOF'\nBlock git push\n\ngit push --force is refused too.\nEOF",
      "git log --oneline main..HEAD",
      "git diff main --stat",
      "git rebase main",
      "git fetch origin",
      "git fetch origin main",
      "git pull --rebase origin main",
      "git reset --hard HEAD~1",
      "git reset --soft main",
      "git commit --amend --no-edit",
      "git checkout main -- src/a.ts",
      "git checkout -- .",
      "git branch -a",
      "git branch --show-current",
      "git branch --contains main",
      "git branch spike main",
      "git branch -D kban/old",
      "git stash && git stash pop",
      "git log --grep=push",
      "git show main:src/a.ts",
      "git -C apps/desktop status",
      "cd apps/desktop && git diff",
      "git -C /repo log --oneline -5",
      "git -C /repo status",
      "git -C /repo worktree list",
      "git -C /repo branch",
      "cd /tmp/other && git init && git commit -m x",
      "git --no-pager log -1",
      "git help push",
      "bun test 2>&1 | tail -20",
      "grep -rn 'git push' src",
      "rg git src",
      "echo 'remember to git push' > notes.txt",
      "find . -path ./.git -prune -o -name '*.ts' -print",
      "cat ../../HEAD",
      "gh pr view 12",
      "gh pr list --state open",
      "gh api repos/acme/app/pulls",
      "gh api -X GET search/issues -f q=bug",
      "ls -la && pwd",
    ]);
  });

  test("the reason says what to do instead", async () => {
    const reason = await check("git push origin HEAD");
    expect(reason).toContain("workers can't push");
    expect(reason).toContain("call card_done");
    expect(reason).toContain("onto main");
    expect(await check("git checkout main")).toContain("main, the branch the app lands work on");
  });
});

describe("a worker in the main checkout", () => {
  test("can't push, or rewrite the checked-out branch", async () => {
    await expectDenied(MAIN, [
      "git push",
      "git push origin main",
      "git reset --hard HEAD~1",
      "git reset HEAD~1",
      "git reset --soft HEAD~",
      "git reset abc123",
      "git rebase -i HEAD~2",
      "git rebase origin/main",
      "git commit --amend -m x",
      "git pull --rebase",
      "git update-ref HEAD abc",
      "git checkout -B main origin/main",
      "git branch -f main HEAD~3",
      "git switch main",
      "cd .git/kban-worktrees/9-other && git commit -m x",
    ]);
  });

  test("can commit and unstage", async () => {
    await expectAllowed(MAIN, [
      "git add -A && git commit -m 'Fix login'",
      "git reset",
      "git reset HEAD src/a.ts",
      "git reset -- src/a.ts",
      "git reset -q",
      "git restore --staged src/a.ts",
      "git pull",
      "git rebase --abort",
      "git checkout -b spike",
      "git switch -c spike",
      "git log origin/main..main",
    ]);
  });

  test("with push after landing on, can push but not force", async () => {
    await expectAllowed(MAIN_PUSHES, ["git push", "git push origin main", "git push -u origin main", "git push --set-upstream origin HEAD"]);
    await expectDenied(MAIN_PUSHES, [
      "git push --force",
      "git push -f",
      "git push -uf origin main",
      "git push --force-with-lease",
      "git push origin +main",
      "git push origin :old-branch",
      "git push --delete origin old",
      "git push --mirror",
      "git push origin $BRANCH",
      "git reset --hard HEAD~2 && git push",
    ]);
  });
});

test("tools without a command aren't checked", async () => {
  expect(await checkToolUse("Read", { file_path: "/repo/.git/HEAD" }, "/repo", MAIN, probe)).toBeNull();
  expect(await checkToolUse("mcp__kban__card_done", { summary: "git push" }, "/repo", MAIN, probe)).toBeNull();
});

test("a command that can't be read is refused only if it might run git", async () => {
  expect(await check("git commit -m 'unclosed")).toContain("couldn't be read");
  expect(await check("echo 'unclosed")).toBeNull();
});

test("parseShell splits commands and finds nested ones", () => {
  const cmds = parseShell("cd a && FOO=1 git -C 'b c' status 2>&1 | tee out.txt; echo \"$(git rev-parse HEAD)\" > x <<EOF\nbody\nEOF\nls")!;
  expect(cmds.map((c) => c.words.map((w) => w.text))).toEqual([["cd", "a"], ["FOO=1", "git", "-C", "b c", "status"], ["tee", "out.txt"], ["echo", ""], ["ls"]]);
  expect(cmds[3]!.nested).toEqual(["git rev-parse HEAD"]);
  expect(cmds[3]!.outputs.map((w) => w.text)).toEqual(["x"]);
  expect(cmds[3]!.heredocs).toEqual(["body"]);
  expect(cmds[3]!.words[1]!.dynamic).toBe(true);
  expect(parseShell("echo 'open")).toBeNull();
});

test("refersTo matches the branch's spellings only", () => {
  for (const ref of ["main", "refs/heads/main", "heads/main", "+main", "main~1", "main^", "main@{1}"]) expect(refersTo(ref, "main")).toBe(true);
  for (const ref of ["origin/main", "refs/remotes/origin/main", "mainline", "kban/main"]) expect(refersTo(ref, "main")).toBe(false);
});

test("with blockPushEnv, git can fetch but not push; without it, the app can still push", () => {
  const dir = mkdtempSync(join(tmpdir(), "kban-guard-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, args: string[], extra: Record<string, string> = {}) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
  try {
    const remote = join(dir, "remote.git");
    const work = join(dir, "work");
    git(dir, ["init", "-q", "--bare", remote]);
    git(dir, ["init", "-q", "-b", "main", work]);
    git(work, ["commit", "-q", "--allow-empty", "-m", "start"]);
    git(work, ["remote", "add", "origin", remote]);
    const blocked = blockPushEnv({});
    expect(blocked).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.kban-push-blocked::.pushInsteadOf", GIT_CONFIG_VALUE_0: "" });

    expect(git(work, ["push", "origin", "main"], blocked).status).not.toBe(0);
    expect(git(work, ["push", remote, "HEAD:other"], blocked).status).not.toBe(0);
    expect(git(work, ["push", ".", "HEAD:copy"], blocked).status).not.toBe(0);
    expect(git(remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).stdout.trim()).toBe("");
    expect(git(work, ["fetch", "origin"], blocked).status).toBe(0);

    // The app's landing queue runs git with its own environment, which isn't changed.
    expect(git(work, ["push", "origin", "main"]).status).toBe(0);
    expect(git(remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).stdout.trim()).toBe("main");

    // Settings the user already has in GIT_CONFIG_* are kept.
    expect(blockPushEnv({ GIT_CONFIG_COUNT: "2" })).toMatchObject({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "url.kban-push-blocked::.pushInsteadOf" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitProbe tells this repository's worktrees from other repositories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kban-guard-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", env });
  try {
    const repo = join(dir, "repo");
    const other = join(dir, "other");
    git(dir, ["init", "-q", "-b", "main", repo]);
    git(repo, ["commit", "-q", "--allow-empty", "-m", "start"]);
    git(repo, ["worktree", "add", "-q", "-b", "kban/1-x", join(repo, ".git", "kban-worktrees", "1-x"), "main"]);
    git(dir, ["init", "-q", other]);
    const wt = join(repo, ".git", "kban-worktrees", "1-x");
    const p = gitProbe(wt);
    expect(await p.sameRepo(repo)).toBe(true);
    expect(await p.sameRepo(join(repo, ".git", "kban-worktrees", "1-x"))).toBe(true);
    expect(await p.sameRepo(other)).toBe(false);
    expect(await p.currentBranch(repo)).toBe("main");
    expect(await p.currentBranch(wt)).toBe("kban/1-x");

    // End to end, with the real probe: committing in the main checkout from the worktree is refused.
    const guard: GitGuard = { root: wt, base: "main", worktree: true, allowPush: false };
    expect(await checkToolUse("Bash", { command: `git -C ${repo} commit -m x` }, wt, guard)).toContain("outside your worktree");
    expect(await checkToolUse("Bash", { command: `cd ${other} && git commit -m x` }, wt, guard)).toBeNull();
    expect(await checkToolUse("Bash", { command: "git commit -m x" }, wt, guard)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
