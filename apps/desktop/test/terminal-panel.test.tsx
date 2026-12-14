import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DesktopProject } from "../src/ipc/contract";
import type { TerminalAttach, TerminalEvents } from "../src/ipc/terminal";

/** Stands in for xterm, which needs a real canvas: records what's written and whether it was disposed. */
class FakeTerminal {
  static all: FakeTerminal[] = [];
  cols = 80;
  rows = 24;
  written: string[] = [];
  disposed = false;
  resets = 0;
  options: Record<string, unknown> = {};
  constructor() {
    FakeTerminal.all.push(this);
  }
  loadAddon() {}
  open() {}
  write(data: string) {
    this.written.push(data);
  }
  reset() {
    this.resets++;
    this.written = [];
  }
  focus() {}
  onData() {
    return { dispose() {} };
  }
  onResize() {
    return { dispose() {} };
  }
  dispose() {
    this.disposed = true;
  }
}
mock.module("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
mock.module("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
mock.module("@xterm/xterm/css/xterm.css", () => ({}));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let TerminalPanel: typeof import("../src/renderer/terminal/TerminalPanel").TerminalPanel;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ TerminalPanel } = await import("../src/renderer/terminal/TerminalPanel"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  FakeTerminal.all = [];
});

/** A main process with the project's shells, answering the terminal's calls and recording them. */
function fakeMain(existing: TerminalAttach[] = []) {
  let shells = [...existing];
  let started = existing.length;
  const calls: [string, ...unknown[]][] = [];
  const listeners = new Map<string, ((payload: unknown) => void)[]>();
  const shell = (number: number): TerminalAttach => ({ id: `p1:${++started}`, number, cwd: "/repo", backlog: "", seq: 0, exitCode: null });
  const invoke = async (channel: string, ...args: unknown[]) => {
    calls.push([channel, ...args]);
    switch (channel) {
      case "terminal:list":
        return shells;
      case "terminal:create": {
        const s = shell(shells.length + 1);
        shells.push(s);
        return { ok: true, terminal: s };
      }
      case "terminal:restart": {
        const old = shells.find((s) => s.id === args[0])!;
        const s = shell(old.number);
        shells = shells.map((x) => (x === old ? s : x));
        return { ok: true, terminal: s };
      }
      case "terminal:close":
        shells = shells.filter((s) => s.id !== args[0]);
        return;
    }
  };
  const on = (event: string, listener: (payload: unknown) => void) => {
    listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    return () => listeners.set(event, listeners.get(event)!.filter((l) => l !== listener));
  };
  const emit = <E extends keyof TerminalEvents>(event: E, payload: TerminalEvents[E]) => {
    for (const l of listeners.get(event) ?? []) l(payload);
  };
  (window as unknown as { kban: unknown }).kban = { invoke, on };
  return { calls, emit, channels: () => calls.map((c) => c[0]) };
}

const project = { id: "p1", repoPath: "/repo" } as unknown as DesktopProject;

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<TerminalPanel project={project} />));
  return { host, root };
}

const tabs = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const panels = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
const click = async (el: Element) => act(async () => void (el as HTMLElement).click());

test("the header has no project name or restart button; the pane opens with a shell when there are none", async () => {
  const main = fakeMain();
  const { host, root } = await mount();
  expect(main.channels()).toEqual(["terminal:list", "terminal:create", "terminal:resize"]);
  expect(tabs(host).map((t) => t.textContent)).toEqual(["Shell 1"]);
  expect(host.querySelector(".terminal-cwd")).toBeNull();
  expect(host.querySelector('[title="Restart the shell"]')).toBeNull();
  expect(host.textContent).not.toContain("repo");
  await act(async () => root.unmount());
});

test("a new tab keeps the others' terminals mounted, and switching tabs only hides them", async () => {
  const main = fakeMain();
  const { host, root } = await mount();
  await click(host.querySelector('[aria-label="New terminal"]')!);
  expect(tabs(host).map((t) => t.textContent)).toEqual(["Shell 1", "Shell 2"]);
  expect(tabs(host).map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "true"]);
  expect(panels(host)).toHaveLength(2);
  expect(panels(host).map((p) => p.classList.contains("is-active"))).toEqual([false, true]);

  // Output reaches each tab's terminal while it's hidden.
  await act(async () => main.emit("terminal:data", { id: "p1:1", seq: 1, data: "one" }));
  await act(async () => main.emit("terminal:data", { id: "p1:2", seq: 1, data: "two" }));
  const [first, second] = FakeTerminal.all;
  expect(first!.written).toEqual(["", "one"]);
  expect(second!.written).toEqual(["", "two"]);

  await click(tabs(host)[0]!);
  expect(panels(host).map((p) => p.classList.contains("is-active"))).toEqual([true, false]);
  expect(FakeTerminal.all).toHaveLength(2);
  expect(FakeTerminal.all.some((t) => t.disposed)).toBe(false);
  expect(first!.resets + second!.resets).toBe(0);
  expect(main.channels().filter((c) => c === "terminal:close")).toEqual([]);
  await act(async () => root.unmount());
});

test("closing a tab kills its shell and disposes only its terminal; closing the last leaves an empty state", async () => {
  const main = fakeMain();
  const { host, root } = await mount();
  await click(host.querySelector('[aria-label="New terminal"]')!);
  await click(host.querySelector('[aria-label="Close Shell 2"]')!);
  expect(main.calls.filter((c) => c[0] === "terminal:close")).toEqual([["terminal:close", "p1:2"]]);
  expect(FakeTerminal.all.map((t) => t.disposed)).toEqual([false, true]);
  expect(tabs(host).map((t) => t.getAttribute("aria-selected"))).toEqual(["true"]);

  await click(host.querySelector('[aria-label="Close Shell 1"]')!);
  expect(tabs(host)).toEqual([]);
  expect(host.querySelector(".terminal-empty")?.textContent).toContain("No terminals open");
  await click(host.querySelector(".terminal-empty button")!);
  expect(tabs(host).map((t) => t.textContent)).toEqual(["Shell 1"]);
  await act(async () => root.unmount());
});

test("a pane that opens again shows the project's running shells with their backlogs, and starts none", async () => {
  const main = fakeMain([
    { id: "p1:1", number: 1, cwd: "/repo", backlog: "$ ls", seq: 4, exitCode: null },
    { id: "p1:2", number: 2, cwd: "/repo", backlog: "bye", seq: 1, exitCode: 0 },
  ]);
  const { host, root } = await mount();
  expect(main.channels()).not.toContain("terminal:create");
  expect(tabs(host).map((t) => t.textContent)).toEqual(["Shell 1", "Shell 2"]);
  expect(FakeTerminal.all.map((t) => t.written)).toEqual([["$ ls"], ["bye"]]);
  // The exited shell's tab offers a new shell in its place.
  expect(host.querySelector(".terminal-exited")?.textContent).toContain("The shell exited.");
  await click(host.querySelector(".terminal-exited button")!);
  expect(main.calls.find((c) => c[0] === "terminal:restart")).toEqual(["terminal:restart", "p1:2", { cols: 80, rows: 24 }]);
  expect(tabs(host).map((t) => t.textContent)).toEqual(["Shell 1", "Shell 2"]);
  expect(host.querySelector(".terminal-exited")).toBeNull();
  // The same terminal, cleared for the new shell.
  expect(FakeTerminal.all).toHaveLength(2);
  expect(FakeTerminal.all[1]!.resets).toBe(1);
  await act(async () => root.unmount());
});
