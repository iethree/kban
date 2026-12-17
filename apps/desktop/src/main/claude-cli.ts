import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/** An agent CLI installed on this Mac (Claude Code or Codex). Agents run it, so they use its sign-in. */
export interface ClaudeCli {
  path: string;
  version: string;
}

const run = (file: string, args: string[], timeout = 5000) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { timeout }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
  );

const isExecutable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Where to look for `claude`: each directory on PATH, then the places its installers use, since an app
 * opened from the Finder doesn't get the PATH a terminal has.
 */
export function claudeCandidates(pathVar: string, home: string): string[] {
  const dirs = [
    ...pathVar.split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return [...new Set(dirs.map((dir) => join(dir, "claude")))];
}

/** Where to look for `codex`: each directory on PATH, then where its installers (npm, Homebrew) put it. */
export function codexCandidates(pathVar: string, home: string): string[] {
  const dirs = [...pathVar.split(delimiter).filter(Boolean), join(home, ".local", "bin"), join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return [...new Set(dirs.map((dir) => join(dir, "codex")))];
}

/** The first candidate that can run, or null. */
export function findClaude(pathVar: string, home: string, canRun: (path: string) => boolean = isExecutable): string | null {
  return claudeCandidates(pathVar, home).find(canRun) ?? null;
}

/**
 * The PATH a login shell sets up. An app opened from the Finder gets a short default PATH, so neither
 * `claude` nor the tools agents run (git, bun, …) would be found without it.
 */
export async function loginShellPath(): Promise<string | null> {
  const shell = process.env.SHELL || "/bin/zsh";
  try {
    const out = await run(shell, ["-ilc", 'printf "\\n__KBAN_PATH__%s\\n" "$PATH"']);
    return out.match(/__KBAN_PATH__(.*)/)?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/** Finds `claude` and asks its version; null when it isn't installed or doesn't run. */
export async function locateClaude(pathVar: string, home: string): Promise<ClaudeCli | null> {
  const path = findClaude(pathVar, home);
  if (!path) return null;
  try {
    const version = (await run(path, ["--version"])).trim().split(/\s+/)[0] ?? "";
    return { path, version };
  } catch {
    return null;
  }
}

/** The version in `codex --version`'s output, e.g. "codex-cli 0.178.0". */
export const codexVersion = (out: string) => out.trim().split(/\s+/).find((w) => /^\d+\.\d+/.test(w)) ?? out.trim();

/** Finds `codex` and asks its version; null when it isn't installed or doesn't run. */
export async function locateCodex(pathVar: string, home: string, canRun: (path: string) => boolean = isExecutable): Promise<ClaudeCli | null> {
  const path = codexCandidates(pathVar, home).find(canRun);
  if (!path) return null;
  try {
    return { path, version: codexVersion(await run(path, ["--version"])) };
  } catch {
    return null;
  }
}
