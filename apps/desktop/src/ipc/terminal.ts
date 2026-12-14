/**
 * The terminal pane's part of the IPC contract (see contract.ts): shells in the project's repository,
 * one per tab, run by the main process in pseudo-terminals and drawn by the renderer.
 */

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** One of a project's shells, as the renderer attaches to it. */
export interface TerminalAttach {
  /** Changes each time the shell is started again; events for other ids are stale. */
  id: string;
  /** The tab's number, its name in the tab strip. A shell started again in the same tab keeps it. */
  number: number;
  cwd: string;
  /** Recent output, so a pane that opens again shows where the shell is. */
  backlog: string;
  /** The `seq` of the last output in the backlog: later events carry higher ones. */
  seq: number;
  /** How the shell ended, or null while it's running. */
  exitCode: number | null;
}

export type TerminalResult = { ok: true; terminal: TerminalAttach } | { ok: false; error: string };

export interface TerminalApi {
  /** The project's shells, in tab order, including any that exited and whose tabs are still open. */
  "terminal:list": (projectId: string) => TerminalAttach[];
  /** Starts a new shell in the project's repository, in a new tab. */
  "terminal:create": (projectId: string, size: TerminalSize) => TerminalResult;
  /** Ends the shell, if it's running, and starts a new one in its tab. */
  "terminal:restart": (id: string, size: TerminalSize) => TerminalResult;
  /** Ends the shell and drops its tab. */
  "terminal:close": (id: string) => void;
  /** Sends keystrokes or pasted text to the shell. */
  "terminal:write": (id: string, data: string) => void;
  "terminal:resize": (id: string, size: TerminalSize) => void;
}

export interface TerminalEvents {
  /** Output from a shell; `seq` counts up from 1 for each shell. */
  "terminal:data": { id: string; seq: number; data: string };
  "terminal:exit": { id: string; exitCode: number };
}

export const TERMINAL_CHANNELS = [
  "terminal:list",
  "terminal:create",
  "terminal:restart",
  "terminal:close",
  "terminal:write",
  "terminal:resize",
] as const satisfies readonly (keyof TerminalApi)[];
export const TERMINAL_EVENTS = ["terminal:data", "terminal:exit"] as const satisfies readonly (keyof TerminalEvents)[];
