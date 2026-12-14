import type { TerminalAttach, TerminalEvents } from "../../ipc/terminal";

/**
 * The terminal pane's tabs. Each tab has a `key` that stays the same while it's open, so its xterm
 * stays mounted, and the attach of the shell it shows now, which changes when that shell starts again.
 */
export interface TerminalTab {
  key: string;
  shell: TerminalAttach;
}

export interface TabsState {
  tabs: TerminalTab[];
  /** The tab shown, or null when there are none. */
  active: string | null;
}

export const NO_TABS: TabsState = { tabs: [], active: null };

/** Tabs for the project's shells as main lists them, showing `active` if it's one of them, else the last. */
export function tabsFromList(shells: readonly TerminalAttach[], active: string | null): TabsState {
  const tabs = shells.map((shell) => ({ key: shell.id, shell }));
  return { tabs, active: tabs.some((t) => t.key === active) ? active : (tabs.at(-1)?.key ?? null) };
}

/** Adds a tab for a new shell at the end, and shows it. */
export function addTab(state: TabsState, shell: TerminalAttach): TabsState {
  if (state.tabs.some((t) => t.shell.id === shell.id)) return { ...state, active: keyOfShell(state, shell.id) };
  return { tabs: [...state.tabs, { key: shell.id, shell }], active: shell.id };
}

export function selectTab(state: TabsState, key: string): TabsState {
  return state.tabs.some((t) => t.key === key) ? { ...state, active: key } : state;
}

/** Drops a tab. If it was shown, the one after it is shown, or else the one before. */
export function closeTab(state: TabsState, key: string): TabsState {
  const at = state.tabs.findIndex((t) => t.key === key);
  if (at < 0) return state;
  const tabs = state.tabs.filter((t) => t.key !== key);
  if (state.active !== key) return { tabs, active: state.active };
  return { tabs, active: (tabs[at] ?? tabs[at - 1])?.key ?? null };
}

/** Puts the shell that was started again in a tab's place. */
export function replaceShell(state: TabsState, key: string, shell: TerminalAttach): TabsState {
  return { ...state, tabs: state.tabs.map((t) => (t.key === key ? { ...t, shell } : t)) };
}

/** Marks a tab's shell as exited, if a tab shows it. */
export function shellExited(state: TabsState, id: string, exitCode: number): TabsState {
  if (!state.tabs.some((t) => t.shell.id === id)) return state;
  return { ...state, tabs: state.tabs.map((t) => (t.shell.id === id ? { ...t, shell: { ...t.shell, exitCode } } : t)) };
}

/** The tab showing the shell `id`, or null. */
export function keyOfShell(state: TabsState, id: string): string | null {
  return state.tabs.find((t) => t.shell.id === id)?.key ?? null;
}

type Data = TerminalEvents["terminal:data"];
type Sink = (data: string) => void;

/** How many events are kept for shells nobody has attached to yet. */
const PENDING_LIMIT = 2000;

/**
 * Sends each shell's output to the tab showing it. Output can arrive before a tab has attached
 * (between main starting the shell and the tab mounting): it's held until then, and whatever is
 * already in the backlog the tab was given is dropped.
 */
export class OutputRouter {
  private sinks = new Map<string, { seq: number; write: Sink }>();
  private pending: Data[] = [];

  /** Takes an event from main. */
  push(event: Data) {
    const sink = this.sinks.get(event.id);
    if (!sink) {
      this.pending.push(event);
      if (this.pending.length > PENDING_LIMIT) this.pending.splice(0, this.pending.length - PENDING_LIMIT);
      return;
    }
    if (event.seq <= sink.seq) return;
    sink.seq = event.seq;
    sink.write(event.data);
  }

  /**
   * Sends output after `seq` from the shell `id` to `write`, starting with any that came early.
   * Returns a function that stops it.
   */
  attach(id: string, seq: number, write: Sink): () => void {
    const sink = { seq, write };
    this.sinks.set(id, sink);
    const early = this.pending.filter((e) => e.id === id);
    this.pending = this.pending.filter((e) => e.id !== id);
    for (const event of early) this.push(event);
    return () => {
      if (this.sinks.get(id) === sink) this.sinks.delete(id);
    };
  }

  /** Drops held output from a shell that no tab will show. */
  forget(id: string) {
    this.pending = this.pending.filter((e) => e.id !== id);
  }
}
