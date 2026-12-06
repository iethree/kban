import type { TerminalAttach, TerminalEvents, TerminalSize } from "../ipc/terminal";

/** The part of node-pty's IPty the terminals use, so tests can run without a real pseudo-terminal. */
export interface Pty {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export type SpawnPty = (file: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => Pty;

export interface TerminalOptions {
  spawn: SpawnPty;
  /** Sends an event to the renderer. */
  emit: <E extends keyof TerminalEvents>(event: E, payload: TerminalEvents[E]) => void;
  /** The user's login shell, e.g. /bin/zsh. */
  shell: string;
  env: Record<string, string | undefined>;
  /** Characters of output kept for a pane that opens again. */
  backlogLimit?: number;
  /**
   * A folder holding SHELL_INIT_FILES, written and ready, or null if it couldn't be. Without one, a
   * shell starts in the project but its startup files can move it elsewhere.
   */
  initDir?: () => string | null;
}

interface Shell {
  id: string;
  cwd: string;
  pty: Pty;
  chunks: string[];
  length: number;
  seq: number;
  running: boolean;
}

const BACKLOG_LIMIT = 256 * 1024;

/** Keeps the size inside what a pseudo-terminal accepts, whatever the renderer measured. */
export function clampSize(size: TerminalSize): TerminalSize {
  const clamp = (n: number, max: number) => (Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : 80);
  return { cols: clamp(size.cols, 1000), rows: clamp(size.rows, 500) };
}

/** The environment a shell starts with: the app's, set up for a colour terminal, without Electron's own variables. */
export function shellEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.startsWith("ELECTRON_")) out[key] = value;
  }
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  out.TERM_PROGRAM = "kban";
  // An app opened from the Finder has no locale, and shells then mangle anything outside ASCII.
  if (!out.LANG) out.LANG = "en_US.UTF-8";
  return out;
}

/** Sources one of the user's zsh startup files from their own ZDOTDIR, then points zsh back at ours for the next one. */
const zshShim = (file: string, last = false) =>
  [
    `KBAN_USER_ZDOTDIR=\${KBAN_USER_ZDOTDIR:-$HOME}`,
    `ZDOTDIR=$KBAN_USER_ZDOTDIR`,
    `[[ -r "$ZDOTDIR/${file}" ]] && builtin source "$ZDOTDIR/${file}"`,
    // A user's .zshenv may set ZDOTDIR; their later files are read from there, and it stays set.
    `if [[ $ZDOTDIR != "$KBAN_USER_ZDOTDIR" ]]; then KBAN_USER_ZDOTDIR=$ZDOTDIR; unset KBAN_ZDOTDIR_UNSET; fi`,
    ...(last
      ? [
          `if [[ -n $KBAN_ZDOTDIR_UNSET ]]; then unset ZDOTDIR; fi`,
          `builtin cd -- "$KBAN_TERMINAL_CWD" 2>/dev/null`,
          `unset KBAN_ZDOTDIR KBAN_USER_ZDOTDIR KBAN_ZDOTDIR_UNSET KBAN_TERMINAL_CWD`,
        ]
      : [`ZDOTDIR=$KBAN_ZDOTDIR`]),
    "",
  ].join("\n");

/**
 * Startup files that run the user's own and then go to the project, so a profile that changes
 * directory (`cd ~/projects` at the end of a .zshrc, say) can't leave the shell somewhere else.
 * Paths are relative to the folder given as `initDir`.
 */
export const SHELL_INIT_FILES: Record<string, string> = {
  // zsh reads these from $ZDOTDIR, in this order, for an interactive login shell.
  "zsh/.zshenv": zshShim(".zshenv"),
  "zsh/.zprofile": zshShim(".zprofile"),
  // /etc/zshrc put the history in ${ZDOTDIR:-$HOME}, which was ours while it ran.
  "zsh/.zshrc": `if [[ $HISTFILE == "$KBAN_ZDOTDIR/.zsh_history" ]]; then HISTFILE=\${KBAN_USER_ZDOTDIR:-$HOME}/.zsh_history; fi\n${zshShim(".zshrc")}`,
  "zsh/.zlogin": zshShim(".zlogin", true),
  // bash reads only one file as a login shell, and --rcfile only works without --login, so this does what --login would.
  "bash/rc": [
    `if [ -r /etc/profile ]; then . /etc/profile; fi`,
    `if [ -r ~/.bash_profile ]; then . ~/.bash_profile`,
    `elif [ -r ~/.bash_login ]; then . ~/.bash_login`,
    `elif [ -r ~/.profile ]; then . ~/.profile; fi`,
    `builtin cd -- "$KBAN_TERMINAL_CWD" 2>/dev/null`,
    `unset KBAN_TERMINAL_CWD`,
    "",
  ].join("\n"),
};

/** How to start `shell` so it ends up in `cwd` once its startup files have run. */
export function shellLaunch(
  shell: string,
  cwd: string,
  initDir: string | null,
  env: Record<string, string | undefined>,
): { args: string[]; env: Record<string, string> } {
  const name = shell.split("/").pop() ?? "";
  if (name === "fish") {
    // Fish runs --init-command after its config files.
    return { args: ["-l", "-C", "builtin cd $KBAN_TERMINAL_CWD 2>/dev/null; set -e KBAN_TERMINAL_CWD"], env: { KBAN_TERMINAL_CWD: cwd } };
  }
  if (initDir && name === "zsh") {
    const ours = `${initDir}/zsh`;
    const extra: Record<string, string> = { ZDOTDIR: ours, KBAN_ZDOTDIR: ours, KBAN_TERMINAL_CWD: cwd };
    if (env.ZDOTDIR) extra.KBAN_USER_ZDOTDIR = env.ZDOTDIR;
    else extra.KBAN_ZDOTDIR_UNSET = "1";
    return { args: ["-l"], env: extra };
  }
  if (initDir && name === "bash") return { args: ["--rcfile", `${initDir}/bash/rc`, "-i"], env: { KBAN_TERMINAL_CWD: cwd } };
  // Other shells start in the project; their startup files have the last word.
  return { args: ["-l"], env: {} };
}

/** One shell per project, in its repository. Shells keep running while their pane is closed, until they exit or the app quits. */
export class Terminals {
  private shells = new Map<string, Shell>();
  private started = 0;
  private readonly limit: number;

  constructor(private options: TerminalOptions) {
    this.limit = options.backlogLimit ?? BACKLOG_LIMIT;
  }

  /** The project's running shell, or a new one in `cwd`. */
  open(projectId: string, cwd: string, size: TerminalSize): TerminalAttach {
    const shell = this.shells.get(projectId);
    if (shell?.running) {
      const { cols, rows } = clampSize(size);
      shell.pty.resize(cols, rows);
      return attach(shell);
    }
    return attach(this.start(projectId, cwd, size));
  }

  /** Ends the project's shell and starts another. */
  restart(projectId: string, cwd: string, size: TerminalSize): TerminalAttach {
    this.close(projectId);
    return attach(this.start(projectId, cwd, size));
  }

  write(id: string, data: string) {
    const shell = this.byId(id);
    if (shell?.running) shell.pty.write(data);
  }

  resize(id: string, size: TerminalSize) {
    const shell = this.byId(id);
    if (!shell?.running) return;
    const { cols, rows } = clampSize(size);
    shell.pty.resize(cols, rows);
  }

  /** Ends the project's shell, e.g. when the project is removed. */
  close(projectId: string) {
    const shell = this.shells.get(projectId);
    if (!shell) return;
    this.shells.delete(projectId);
    if (shell.running) {
      shell.running = false;
      try {
        shell.pty.kill();
      } catch {}
    }
  }

  closeAll() {
    for (const projectId of [...this.shells.keys()]) this.close(projectId);
  }

  private byId(id: string) {
    for (const shell of this.shells.values()) if (shell.id === id) return shell;
    return undefined;
  }

  private start(projectId: string, cwd: string, size: TerminalSize): Shell {
    const { cols, rows } = clampSize(size);
    // A login shell, so it reads the user's profile and has the PATH their terminal has, and then goes to the project.
    const launch = shellLaunch(this.options.shell, cwd, this.options.initDir?.() ?? null, this.options.env);
    const env = { ...shellEnv(this.options.env), ...launch.env };
    const pty = this.options.spawn(this.options.shell, launch.args, { cwd, env, cols, rows });
    const shell: Shell = { id: `${projectId}:${++this.started}`, cwd, pty, chunks: [], length: 0, seq: 0, running: true };
    this.shells.set(projectId, shell);
    pty.onData((data) => {
      if (this.shells.get(projectId) !== shell) return;
      this.remember(shell, data);
      this.options.emit("terminal:data", { id: shell.id, seq: shell.seq, data });
    });
    pty.onExit(({ exitCode }) => {
      if (this.shells.get(projectId) !== shell || !shell.running) return;
      shell.running = false;
      this.options.emit("terminal:exit", { id: shell.id, exitCode });
    });
    return shell;
  }

  private remember(shell: Shell, data: string) {
    shell.seq++;
    shell.chunks.push(data);
    shell.length += data.length;
    // Whole chunks go while the rest still fill the backlog; then the oldest one left is cut to fit.
    while (shell.chunks.length > 1 && shell.length - shell.chunks[0]!.length >= this.limit) shell.length -= shell.chunks.shift()!.length;
    if (shell.length > this.limit) {
      shell.chunks[0] = shell.chunks[0]!.slice(shell.length - this.limit);
      shell.length = this.limit;
    }
  }
}

function attach(shell: Shell): TerminalAttach {
  return { id: shell.id, cwd: shell.cwd, backlog: shell.chunks.join(""), seq: shell.seq };
}
