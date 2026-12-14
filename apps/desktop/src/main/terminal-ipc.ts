import { accessSync, chmodSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { TerminalApi, TerminalAttach, TerminalEvents, TerminalResult } from "../ipc/terminal";
import { SHELL_INIT_FILES, Terminals, type SpawnPty } from "./terminal";

type Handle = <C extends keyof TerminalApi>(channel: C, fn: (...args: Parameters<TerminalApi[C]>) => ReturnType<TerminalApi[C]>) => void;

/**
 * node-pty, loaded when the first terminal opens (it's a native module kept out of the bundle, see
 * scripts/build.ts), so a problem with it breaks only the terminal.
 */
function nodePty(): SpawnPty {
  const pty = require("node-pty") as typeof import("node-pty");
  makeSpawnHelperExecutable();
  return (file, args, options) => pty.spawn(file, args, { name: "xterm-256color", ...options });
}

/**
 * node-pty starts shells through its spawn-helper binary, which its package ships without the
 * execute bit. Packaging sets it (scripts/package.ts); this covers running from source.
 */
function makeSpawnHelperExecutable() {
  try {
    const lib = dirname(require.resolve("node-pty"));
    const helper = join(lib, "..", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper").replace("app.asar", "app.asar.unpacked");
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  } catch (err) {
    console.warn("Couldn't check node-pty's spawn-helper:", err);
  }
}

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Writes the shells' startup files into `dir`, unless they're there as they should be, and returns it, or
 * null if they can't be written, in which case shells start without them.
 */
export function writeShellInit(dir: string): string | null {
  try {
    for (const [name, content] of Object.entries(SHELL_INIT_FILES)) {
      const path = join(dir, name);
      try {
        if (readFileSync(path, "utf8") === content) continue;
      } catch {}
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    return dir;
  } catch (err) {
    console.warn("Couldn't write the terminal's shell startup files:", err);
    return null;
  }
}

/** Registers the terminal pane's calls. Returns the terminals, so the app can end them when a project is removed or it quits. */
export function registerTerminals({
  handle,
  emit,
  repoPath,
  initDir,
}: {
  handle: Handle;
  emit: (event: keyof TerminalEvents, payload: TerminalEvents[keyof TerminalEvents]) => void;
  /** The project's repository, or null if there's no such project. */
  repoPath: (projectId: string) => string | null;
  /** Where the shells' startup files go, so a profile that changes directory can't keep a shell out of its project. */
  initDir: string;
}): Terminals {
  let spawn: SpawnPty | null = null;
  const terminals = new Terminals({
    spawn: (...args) => (spawn ??= nodePty())(...args),
    emit,
    shell: process.env.SHELL || userInfo().shell || "/bin/zsh",
    env: process.env,
    initDir: () => writeShellInit(initDir),
  });
  const cwdOf = (projectId: string) => {
    const path = repoPath(projectId);
    if (path === null) throw new Error("There's no such project.");
    return isDirectory(path) ? path : homedir();
  };
  const result = (fn: () => TerminalAttach | null): TerminalResult => {
    try {
      const terminal = fn();
      return terminal ? { ok: true, terminal } : { ok: false, error: "That terminal has closed." };
    } catch (err) {
      console.error(err);
      return { ok: false, error: `Couldn't start a shell: ${err instanceof Error ? err.message : String(err)}` };
    }
  };
  handle("terminal:list", (projectId) => terminals.list(String(projectId)));
  handle("terminal:create", (projectId, size) => result(() => terminals.create(projectId, cwdOf(projectId), size)));
  handle("terminal:restart", (id, size) =>
    result(() => {
      const projectId = terminals.projectOf(id);
      return projectId === null ? null : terminals.restart(id, cwdOf(projectId), size);
    }),
  );
  handle("terminal:close", (id) => terminals.close(String(id)));
  handle("terminal:write", (id, data) => terminals.write(id, String(data)));
  handle("terminal:resize", (id, size) => terminals.resize(id, size));
  return terminals;
}
