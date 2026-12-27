import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The file that links a repository to its board, shared with the kban CLI. `.kanban` is its old name. */
export const LINK_FILE = ".kban";
const OLD_LINK_FILE = ".kanban";

export interface LinkFile {
  /** The project's page URL. */
  project: string;
  /** The name agents use on the board. */
  agent?: string;
  key?: string;
}

export function isGitRepo(dir: string): boolean {
  return spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).status === 0;
}

/** The repository's link file, if it has a readable one. Only looks in `dir` itself, not its parents. */
export function readLinkFile(dir: string): (LinkFile & { path: string }) | null {
  for (const name of [LINK_FILE, OLD_LINK_FILE]) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LinkFile>;
      if (typeof parsed.project !== "string") return null;
      return {
        path,
        project: parsed.project,
        ...(typeof parsed.agent === "string" ? { agent: parsed.agent } : {}),
        ...(typeof parsed.key === "string" ? { key: parsed.key } : {}),
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Writes `.kban`, so the CLI and `/kban next` in this repository use the same board. It can hold the
 * board's key, so only its owner may read it. It is written whole and then renamed into place, so a
 * crash can't leave a half-written file and lose the key.
 */
export function writeLinkFile(dir: string, link: LinkFile, name = LINK_FILE) {
  const path = join(dir, name);
  const temp = join(dir, `${name}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
    // The mode above is only used when the file is new, and the umask can narrow it further.
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Writes `key` into the link file at `link.path`, or removes the key from it when `key` is null.
 * Makes sure git ignores the file first. Returns true in `tracked` if git tracks the file, so the key
 * can end up in the repository's history.
 */
export function writeLinkKey(link: LinkFile & { path: string }, key: string | null): { tracked: boolean } {
  const { path, key: _old, ...rest } = link;
  const dir = dirname(path);
  const name = basename(path);
  const { tracked } = key ? ignoreLinkFile(dir, name) : { tracked: isTracked(dir, name) };
  writeLinkFile(dir, key ? { ...rest, key } : rest, name);
  return { tracked };
}

/** True if git tracks the file, so whatever is written into it can end up in the repository's history. */
export function isTracked(dir: string, name: string): boolean {
  return spawnSync("git", ["ls-files", "--error-unmatch", name], { cwd: dir }).status === 0;
}

/**
 * Makes sure git ignores the link file, which can hold the board's key. Adds it to the repository's
 * .gitignore when it isn't ignored already. Returns true if git already tracks the file, which means
 * its key is in the repository's history.
 */
export function ignoreLinkFile(dir: string, name = LINK_FILE): { tracked: boolean } {
  const ignored = spawnSync("git", ["check-ignore", "-q", "--no-index", name], { cwd: dir }).status === 0;
  if (!ignored) {
    const gitignore = join(dir, ".gitignore");
    const current = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    appendFileSync(gitignore, `${prefix}# kban board link (can contain the board's key)\n${name}\n`);
  }
  return { tracked: isTracked(dir, name) };
}
