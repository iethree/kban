import { afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Hermetic git: no user config, a fixed identity, and none of the GIT_CONFIG_* the tests run under
// (an agent started by the app has its pushes blocked that way).
for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete process.env[key];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

/** Runs git in `cwd` and returns its trimmed output. */
export const sh = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

const repos: string[] = [];
afterAll(() => {
  for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A git repository with one commit (a.txt) on main, removed after the test file's tests. */
export function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "kban-workers-"));
  repos.push(repo);
  sh(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "start");
  return repo;
}
