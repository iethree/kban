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
    // A login shell, so it reads the user's profile and has the PATH their terminal has.
    const pty = this.options.spawn(this.options.shell, ["-l"], { cwd, env: shellEnv(this.options.env), cols, rows });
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
