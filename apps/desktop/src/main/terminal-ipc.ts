import { accessSync, chmodSync, constants, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { TerminalApi, TerminalEvents } from "../ipc/terminal";
import { Terminals, type SpawnPty } from "./terminal";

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

/** Registers the terminal pane's calls. Returns the terminals, so the app can end them when it quits. */
export function registerTerminals({
  handle,
  emit,
  repoPath,
}: {
  handle: Handle;
  emit: (event: keyof TerminalEvents, payload: TerminalEvents[keyof TerminalEvents]) => void;
  /** The project's repository, or null if there's no such project. */
  repoPath: (projectId: string) => string | null;
}): Terminals {
  let spawn: SpawnPty | null = null;
  const terminals = new Terminals({
    spawn: (...args) => (spawn ??= nodePty())(...args),
    emit,
    shell: process.env.SHELL || userInfo().shell || "/bin/zsh",
    env: process.env,
  });
  const cwdOf = (projectId: string) => {
    const path = repoPath(projectId);
    if (path === null) throw new Error("There's no such project.");
    return isDirectory(path) ? path : homedir();
  };
  const result = (fn: () => ReturnType<Terminals["open"]>) => {
    try {
      return { ok: true as const, terminal: fn() };
    } catch (err) {
      console.error(err);
      return { ok: false as const, error: `Couldn't start a shell: ${err instanceof Error ? err.message : String(err)}` };
    }
  };
  handle("terminal:open", (projectId, size) => result(() => terminals.open(projectId, cwdOf(projectId), size)));
  handle("terminal:restart", (projectId, size) => result(() => terminals.restart(projectId, cwdOf(projectId), size)));
  handle("terminal:write", (id, data) => terminals.write(id, String(data)));
  handle("terminal:resize", (id, size) => terminals.resize(id, size));
  return terminals;
}
