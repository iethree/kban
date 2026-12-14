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
  projectId: string;
  /** The tab's number, shown as its name; it keeps it when its shell starts again. */
  number: number;
  cwd: string;
  pty: Pty;
  chunks: string[];
  length: number;
  seq: number;
  running: boolean;
  /** How the shell ended, once it has. */
  exitCode: number | null;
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

/**
 * A project's shells, one per tab of its terminal pane, each in its repository. Shells keep running
 * while the pane is closed, until their tab closes, they exit, the project is removed or the app quits.
 */
export class Terminals {
  /** Each project's shells, in tab order. A shell that exited stays until its tab closes. */
  private projects = new Map<string, Shell[]>();
  private started = 0;
  private readonly limit: number;

  constructor(private options: TerminalOptions) {
    this.limit = options.backlogLimit ?? BACKLOG_LIMIT;
  }

  /** The project's shells, in tab order, with their backlogs. */
  list(projectId: string): TerminalAttach[] {
    return (this.projects.get(projectId) ?? []).map(attach);
  }

  /** A new shell in `cwd`, in a new tab after the project's others. */
  create(projectId: string, cwd: string, size: TerminalSize): TerminalAttach {
    const shells = this.projects.get(projectId) ?? [];
    const shell = this.start(projectId, nextNumber(shells), cwd, size);
    this.projects.set(projectId, [...shells, shell]);
    return attach(shell);
  }

  /** Ends the shell, if it's running, and starts another in its tab, in `cwd`. Null if there's no such shell. */
  restart(id: string, cwd: string, size: TerminalSize): TerminalAttach | null {
    const old = this.byId(id);
    if (!old) return null;
    this.kill(old);
    const shell = this.start(old.projectId, old.number, cwd, size);
    this.projects.set(old.projectId, this.projects.get(old.projectId)!.map((s) => (s === old ? shell : s)));
    return attach(shell);
  }

  /** The project a shell belongs to, or null if there's no such shell. */
  projectOf(id: string): string | null {
    return this.byId(id)?.projectId ?? null;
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

  /** Ends a shell and drops its tab. */
  close(id: string) {
    const shell = this.byId(id);
    if (!shell) return;
    const rest = this.projects.get(shell.projectId)!.filter((s) => s !== shell);
    if (rest.length) this.projects.set(shell.projectId, rest);
    else this.projects.delete(shell.projectId);
    this.kill(shell);
  }

  /** Ends all the project's shells, e.g. when the project is removed. */
  closeProject(projectId: string) {
    const shells = this.projects.get(projectId) ?? [];
    this.projects.delete(projectId);
    for (const shell of shells) this.kill(shell);
  }

  closeAll() {
    for (const projectId of [...this.projects.keys()]) this.closeProject(projectId);
  }

  private byId(id: string) {
    for (const shells of this.projects.values()) for (const shell of shells) if (shell.id === id) return shell;
    return undefined;
  }

  /** Whether `shell` is still one of its project's tabs, so its output and exit still matter. */
  private current(shell: Shell) {
    return this.projects.get(shell.projectId)?.includes(shell) ?? false;
  }

  private kill(shell: Shell) {
    if (!shell.running) return;
    shell.running = false;
    try {
      shell.pty.kill();
    } catch {}
  }

  private start(projectId: string, number: number, cwd: string, size: TerminalSize): Shell {
    const { cols, rows } = clampSize(size);
    // A login shell, so it reads the user's profile and has the PATH their terminal has, and then goes to the project.
    const launch = shellLaunch(this.options.shell, cwd, this.options.initDir?.() ?? null, this.options.env);
    const env = { ...shellEnv(this.options.env), ...launch.env };
    const pty = this.options.spawn(this.options.shell, launch.args, { cwd, env, cols, rows });
    const shell: Shell = { id: `${projectId}:${++this.started}`, projectId, number, cwd, pty, chunks: [], length: 0, seq: 0, running: true, exitCode: null };
    pty.onData((data) => {
      if (!shell.running || !this.current(shell)) return;
      this.remember(shell, data);
      this.options.emit("terminal:data", { id: shell.id, seq: shell.seq, data });
    });
    pty.onExit(({ exitCode }) => {
      if (!shell.running || !this.current(shell)) return;
      shell.running = false;
      shell.exitCode = exitCode;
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

/** The lowest tab number none of `shells` has, so a new tab takes the place of one that closed. */
export function nextNumber(shells: readonly { number: number }[]): number {
  const taken = new Set(shells.map((s) => s.number));
  let n = 1;
  while (taken.has(n)) n++;
  return n;
}

function attach(shell: Shell): TerminalAttach {
  return { id: shell.id, number: shell.number, cwd: shell.cwd, backlog: shell.chunks.join(""), seq: shell.seq, exitCode: shell.running ? null : shell.exitCode };
}
