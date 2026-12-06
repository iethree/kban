/**
 * The terminal pane's part of the IPC contract (see contract.ts): a shell in the project's repository,
 * run by the main process in a pseudo-terminal and drawn by the renderer.
 */

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** A project's shell, as the renderer attaches to it. */
export interface TerminalAttach {
  /** Changes each time the shell is started again; events for other ids are stale. */
  id: string;
  cwd: string;
  /** Recent output, so a pane that opens again shows where the shell is. */
  backlog: string;
  /** The `seq` of the last output in the backlog: later events carry higher ones. */
  seq: number;
}

export interface TerminalApi {
  /** The project's shell, started in its repository if it isn't running. */
  "terminal:open": (projectId: string, size: TerminalSize) => { ok: true; terminal: TerminalAttach } | { ok: false; error: string };
  /** Ends the project's shell, if it's running, and starts a new one. */
  "terminal:restart": (projectId: string, size: TerminalSize) => { ok: true; terminal: TerminalAttach } | { ok: false; error: string };
  /** Sends keystrokes or pasted text to the shell. */
  "terminal:write": (id: string, data: string) => void;
  "terminal:resize": (id: string, size: TerminalSize) => void;
}

export interface TerminalEvents {
  /** Output from a shell; `seq` counts up from 1 for each shell. */
  "terminal:data": { id: string; seq: number; data: string };
  "terminal:exit": { id: string; exitCode: number };
}

export const TERMINAL_CHANNELS = ["terminal:open", "terminal:restart", "terminal:write", "terminal:resize"] as const satisfies readonly (keyof TerminalApi)[];
export const TERMINAL_EVENTS = ["terminal:data", "terminal:exit"] as const satisfies readonly (keyof TerminalEvents)[];
