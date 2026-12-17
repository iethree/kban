import { expect, test } from "bun:test";
import type { TerminalEvents } from "../src/ipc/terminal";
import { clampSize, nextNumber, shellEnv, Terminals, type Pty, type SpawnPty } from "../src/main/terminal";
import { dragWidths, loadPanes, loadWidths, saveWidths, setPane, splitColumns } from "../src/renderer/panes";

class FakePty implements Pty {
  written: string[] = [];
  sizes: [number, number][] = [];
  killed = false;
  private dataListeners: ((data: string) => void)[] = [];
  private exitListeners: ((event: { exitCode: number }) => void)[] = [];
  constructor(
    public file: string,
    public args: string[],
    public options: Parameters<SpawnPty>[2],
  ) {}
  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener);
  }
  onExit(listener: (event: { exitCode: number }) => void) {
    this.exitListeners.push(listener);
  }
  write(data: string) {
    this.written.push(data);
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killed = true;
    this.exit(129);
  }
  output(data: string) {
    for (const l of this.dataListeners) l(data);
  }
  exit(exitCode: number) {
    for (const l of this.exitListeners) l({ exitCode });
  }
}

function setup(backlogLimit?: number) {
  const ptys: FakePty[] = [];
  const events: { event: keyof TerminalEvents; payload: unknown }[] = [];
  const terminals = new Terminals({
    spawn: (file, args, options) => {
      const pty = new FakePty(file, args, options);
      ptys.push(pty);
      return pty;
    },
    emit: (event, payload) => events.push({ event, payload }),
    shell: "/bin/zsh",
    env: { PATH: "/usr/bin", HOME: "/Users/me", ELECTRON_RUN_AS_NODE: "1" },
    backlogLimit,
  });
  return { terminals, ptys, events };
}

const SIZE = { cols: 80, rows: 24 };

test("a project's shell starts in its repository as a login shell", () => {
  const { terminals, ptys } = setup();
  const attached = terminals.create("p1", "/repo", { cols: 100, rows: 30 });
  expect(attached).toEqual({ id: "p1:1", number: 1, cwd: "/repo", backlog: "", seq: 0, exitCode: null });
  expect(ptys).toHaveLength(1);
  expect(ptys[0]!.file).toBe("/bin/zsh");
  expect(ptys[0]!.args).toEqual(["-l"]);
  expect(ptys[0]!.options).toMatchObject({ cwd: "/repo", cols: 100, rows: 30 });
  expect(ptys[0]!.options.env.TERM).toBe("xterm-256color");
  expect(ptys[0]!.options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});

test("output is sent with a sequence number, and listing the shells returns it as the backlog", () => {
  const { terminals, ptys, events } = setup();
  terminals.create("p1", "/repo", SIZE);
  ptys[0]!.output("$ ");
  ptys[0]!.output("ls\r\n");
  expect(events).toEqual([
    { event: "terminal:data", payload: { id: "p1:1", seq: 1, data: "$ " } },
    { event: "terminal:data", payload: { id: "p1:1", seq: 2, data: "ls\r\n" } },
  ]);
  expect(terminals.list("p1")).toEqual([{ id: "p1:1", number: 1, cwd: "/repo", backlog: "$ ls\r\n", seq: 2, exitCode: null }]);
  // Listing reattaches to running shells; it starts none.
  expect(ptys).toHaveLength(1);
  expect(terminals.list("p2")).toEqual([]);
});

test("a project has a shell per tab, in tab order, each with its own input, size and output", () => {
  const { terminals, ptys } = setup();
  const a = terminals.create("p1", "/repo", SIZE);
  const b = terminals.create("p1", "/repo", SIZE);
  const c = terminals.create("p2", "/other", SIZE);
  expect([a.id, b.id, c.id]).toEqual(["p1:1", "p1:2", "p2:3"]);
  expect([a.number, b.number, c.number]).toEqual([1, 2, 1]);
  terminals.write(b.id, "echo hi\r");
  terminals.resize(a.id, { cols: 90, rows: 20 });
  expect(ptys[0]!.written).toEqual([]);
  expect(ptys[1]!.written).toEqual(["echo hi\r"]);
  expect(ptys[0]!.sizes).toEqual([[90, 20]]);
  expect(ptys[1]!.sizes).toEqual([]);
  ptys[0]!.output("a");
  ptys[1]!.output("b");
  expect(terminals.list("p1").map((t) => [t.id, t.backlog])).toEqual([["p1:1", "a"], ["p1:2", "b"]]);
  expect(terminals.list("p2").map((t) => t.id)).toEqual(["p2:3"]);
  terminals.write("nope", "x");
});

test("closing a tab kills its shell and no other, and a new tab takes the lowest free number", () => {
  const { terminals, ptys, events } = setup();
  const a = terminals.create("p1", "/repo", SIZE);
  terminals.create("p1", "/repo", SIZE);
  terminals.create("p1", "/repo", SIZE);
  terminals.close(a.id);
  expect(ptys.map((p) => p.killed)).toEqual([true, false, false]);
  expect(terminals.list("p1").map((t) => t.number)).toEqual([2, 3]);
  // The killed shell's exit and late output aren't reported.
  ptys[0]!.output("late");
  expect(events).toEqual([]);
  expect(terminals.create("p1", "/repo", SIZE).number).toBe(1);
  expect(terminals.list("p1").map((t) => t.number)).toEqual([2, 3, 1]);
  terminals.close(a.id);
  expect(ptys.filter((p) => p.killed)).toHaveLength(1);
});

test("the backlog keeps only the latest output", () => {
  const { terminals, ptys } = setup(10);
  terminals.create("p1", "/repo", SIZE);
  ptys[0]!.output("0123456789");
  ptys[0]!.output("abcdef");
  expect(terminals.list("p1")[0]!.backlog).toBe("6789abcdef");
  ptys[0]!.output("x".repeat(25));
  expect(terminals.list("p1")[0]!.backlog).toBe("x".repeat(10));
});

test("a shell that exits is reported and keeps its tab until it's closed or started again", () => {
  const { terminals, ptys, events } = setup();
  const a = terminals.create("p1", "/repo", SIZE);
  ptys[0]!.output("bye");
  ptys[0]!.exit(0);
  expect(events.at(-1)).toEqual({ event: "terminal:exit", payload: { id: "p1:1", exitCode: 0 } });
  terminals.write(a.id, "ignored");
  expect(ptys[0]!.written).toEqual([]);
  expect(terminals.list("p1")).toEqual([{ id: "p1:1", number: 1, cwd: "/repo", backlog: "bye", seq: 1, exitCode: 0 }]);
  const next = terminals.restart(a.id, "/repo", SIZE);
  expect(next).toEqual({ id: "p1:2", number: 1, cwd: "/repo", backlog: "", seq: 0, exitCode: null });
  expect(terminals.list("p1").map((t) => t.id)).toEqual(["p1:2"]);
});

test("restart kills the shell quietly and starts another in the same tab; late output from the old one is dropped", () => {
  const { terminals, ptys, events } = setup();
  terminals.create("p1", "/repo", SIZE);
  const b = terminals.create("p1", "/repo", SIZE);
  terminals.create("p1", "/repo", SIZE);
  const next = terminals.restart(b.id, "/repo", SIZE)!;
  expect(ptys[1]!.killed).toBe(true);
  expect(next).toMatchObject({ id: "p1:4", number: 2 });
  expect(terminals.list("p1").map((t) => t.id)).toEqual(["p1:1", "p1:4", "p1:3"]);
  expect(terminals.projectOf(next.id)).toBe("p1");
  ptys[1]!.output("late");
  expect(events).toEqual([]);
  expect(terminals.restart("nope", "/repo", SIZE)).toBeNull();
  expect(terminals.projectOf("nope")).toBeNull();
});

test("closing a project kills its shells only; closeAll kills every shell", () => {
  const { terminals, ptys } = setup();
  terminals.create("p1", "/a", SIZE);
  terminals.create("p1", "/a", SIZE);
  terminals.create("p2", "/b", SIZE);
  terminals.closeProject("p1");
  expect(ptys.map((p) => p.killed)).toEqual([true, true, false]);
  expect(terminals.list("p1")).toEqual([]);
  terminals.create("p3", "/c", SIZE);
  terminals.closeAll();
  expect(ptys.map((p) => p.killed)).toEqual([true, true, true, true]);
  expect(terminals.list("p2")).toEqual([]);
});

test("the lowest free tab number is used", () => {
  expect(nextNumber([])).toBe(1);
  expect(nextNumber([{ number: 1 }, { number: 2 }])).toBe(3);
  expect(nextNumber([{ number: 3 }, { number: 1 }])).toBe(2);
});

test("sizes are clamped to what a pseudo-terminal accepts", () => {
  expect(clampSize({ cols: 0, rows: -3 })).toEqual({ cols: 1, rows: 1 });
  expect(clampSize({ cols: 99999, rows: 12.7 })).toEqual({ cols: 1000, rows: 12 });
  expect(clampSize({ cols: NaN, rows: Infinity })).toEqual({ cols: 80, rows: 80 });
});

test("the shell gets a UTF-8 locale when the app has none, but keeps the user's", () => {
  expect(shellEnv({}).LANG).toBe("en_US.UTF-8");
  expect(shellEnv({ LANG: "de_DE.UTF-8" }).LANG).toBe("de_DE.UTF-8");
});

test("hiding the last pane shows the board", () => {
  expect(setPane({ board: true, chat: false, terminal: false, code: false, github: false, commands: false }, "board", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  expect(setPane({ board: false, chat: true, terminal: false, code: false, github: false, commands: false }, "chat", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  expect(setPane({ board: true, chat: true, terminal: false, code: false, github: false, commands: false }, "board", false)).toEqual({ board: false, chat: true, terminal: false, code: false, github: false, commands: false });
  expect(setPane({ board: true, chat: false, terminal: false, code: true, github: false, commands: false }, "board", false)).toEqual({ board: false, chat: false, terminal: false, code: true, github: false, commands: false });
  expect(setPane({ board: false, chat: false, terminal: false, code: false, github: true, commands: false }, "github", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  expect(setPane({ board: false, chat: false, terminal: false, code: true, github: false, commands: false }, "code", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
});

const BOARD = { id: "board", min: 320, width: 640 };
const CHAT = { id: "chat", min: 280, width: 380 };
const TERM = { id: "terminal", min: 260, width: 540 };

test("the flexible pane takes the rest; the others take up to their width, with a handle between each", () => {
  expect(splitColumns([BOARD], {}, "board")).toBe("minmax(320px, 1fr)");
  expect(splitColumns([BOARD, CHAT, TERM], {}, "board")).toBe("minmax(320px, 1fr) 1px minmax(0, 380px) 1px minmax(0, 540px)");
  expect(splitColumns([BOARD, CHAT, TERM], { chat: 500, terminal: 100 }, "board")).toBe("minmax(320px, 1fr) 1px minmax(0, 500px) 1px minmax(0, 260px)");
  // Without the board, the last pane shown takes the rest.
  expect(splitColumns([CHAT, TERM], { chat: 450 }, "board")).toBe("minmax(0, 450px) 1px minmax(260px, 1fr)");
  expect(splitColumns([TERM], {}, "board")).toBe("minmax(260px, 1fr)");
});

test("dragging the handle beside the flexible pane resizes the other pane, within its minimum and the room left", () => {
  const panes = [BOARD, CHAT, TERM];
  // Dragging the board|chat handle left widens the chat.
  expect(dragWidths(panes, {}, "board", 0, -100, 1600)).toEqual({ chat: 480, terminal: 540 });
  expect(dragWidths(panes, {}, "board", 0, 300, 1600)).toEqual({ chat: 280, terminal: 540 });
  // The board keeps its 320px: 1600 - 2 handles - 320 - 540 leaves 738 for the chat.
  expect(dragWidths(panes, {}, "board", 0, -2000, 1600)).toEqual({ chat: 738, terminal: 540 });
  // Without the board the terminal is flexible, so the chat|terminal handle resizes the chat.
  expect(dragWidths([CHAT, TERM], {}, "board", 0, 50, 1000)).toEqual({ chat: 430 });
});

test("dragging between two fixed panes moves width from one to the other", () => {
  const panes = [BOARD, CHAT, TERM];
  expect(dragWidths(panes, {}, "board", 1, 100, 1600)).toEqual({ chat: 480, terminal: 440 });
  expect(dragWidths(panes, {}, "board", 1, 1000, 1600)).toEqual({ chat: 660, terminal: 260 });
  expect(dragWidths(panes, {}, "board", 1, -1000, 1600)).toEqual({ chat: 280, terminal: 640 });
  expect(dragWidths(panes, {}, "board", 5, 10, 1600)).toEqual({});
});

test("saved widths are read back, ignoring anything that isn't a width", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  expect(loadWidths(storage, "w")).toEqual({});
  saveWidths(storage, "w", { chat: 420 });
  expect(loadWidths(storage, "w")).toEqual({ chat: 420 });
  store.set("w", JSON.stringify({ chat: "wide", terminal: -1, board: 700 }));
  expect(loadWidths(storage, "w")).toEqual({ board: 700 });
  store.set("w", "nope");
  expect(loadWidths(storage, "w")).toEqual({});
});

test("panes saved in localStorage are read, and the old chat setting is read when there's nothing saved", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  expect(loadPanes(storage)).toEqual({ board: true, chat: true, terminal: false, code: false, github: false, commands: false });
  store.set("kban.chatOpen", "0");
  expect(loadPanes(storage)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  store.set("kban.panes", JSON.stringify({ board: false, chat: false, terminal: true, code: false, github: false, commands: false }));
  expect(loadPanes(storage)).toEqual({ board: false, chat: false, terminal: true, code: false, github: false, commands: false });
  store.set("kban.panes", JSON.stringify({ board: false, chat: false, terminal: false, code: false, github: false, commands: false }));
  expect(loadPanes(storage)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  store.set("kban.panes", "{not json");
  expect(loadPanes(storage)).toEqual({ board: true, chat: true, terminal: false, code: false, github: false, commands: false });
});
