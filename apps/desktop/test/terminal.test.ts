import { expect, test } from "bun:test";
import type { TerminalEvents } from "../src/ipc/terminal";
import { clampSize, shellEnv, Terminals, type Pty, type SpawnPty } from "../src/main/terminal";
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

test("a project's shell starts in its repository as a login shell", () => {
  const { terminals, ptys } = setup();
  const attached = terminals.open("p1", "/repo", { cols: 100, rows: 30 });
  expect(attached).toEqual({ id: "p1:1", cwd: "/repo", backlog: "", seq: 0 });
  expect(ptys).toHaveLength(1);
  expect(ptys[0]!.file).toBe("/bin/zsh");
  expect(ptys[0]!.args).toEqual(["-l"]);
  expect(ptys[0]!.options).toMatchObject({ cwd: "/repo", cols: 100, rows: 30 });
  expect(ptys[0]!.options.env.TERM).toBe("xterm-256color");
  expect(ptys[0]!.options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});

test("output is sent with a sequence number, and opening again returns it as the backlog", () => {
  const { terminals, ptys, events } = setup();
  terminals.open("p1", "/repo", { cols: 80, rows: 24 });
  ptys[0]!.output("$ ");
  ptys[0]!.output("ls\r\n");
  expect(events).toEqual([
    { event: "terminal:data", payload: { id: "p1:1", seq: 1, data: "$ " } },
    { event: "terminal:data", payload: { id: "p1:1", seq: 2, data: "ls\r\n" } },
  ]);
  const again = terminals.open("p1", "/elsewhere", { cols: 120, rows: 40 });
  expect(again).toEqual({ id: "p1:1", cwd: "/repo", backlog: "$ ls\r\n", seq: 2 });
  // The running shell is reused and resized to the new pane, not started again.
  expect(ptys).toHaveLength(1);
  expect(ptys[0]!.sizes).toEqual([[120, 40]]);
});

test("each project has its own shell, and input and resizes go to the right one", () => {
  const { terminals, ptys } = setup();
  const a = terminals.open("p1", "/a", { cols: 80, rows: 24 });
  const b = terminals.open("p2", "/b", { cols: 80, rows: 24 });
  expect(a.id).not.toBe(b.id);
  terminals.write(b.id, "echo hi\r");
  terminals.resize(a.id, { cols: 90, rows: 20 });
  expect(ptys[0]!.written).toEqual([]);
  expect(ptys[1]!.written).toEqual(["echo hi\r"]);
  expect(ptys[0]!.sizes).toEqual([[90, 20]]);
  terminals.write("nope", "x");
});

test("the backlog keeps only the latest output", () => {
  const { terminals, ptys } = setup(10);
  terminals.open("p1", "/repo", { cols: 80, rows: 24 });
  ptys[0]!.output("0123456789");
  ptys[0]!.output("abcdef");
  expect(terminals.open("p1", "/repo", { cols: 80, rows: 24 }).backlog).toBe("6789abcdef");
  ptys[0]!.output("x".repeat(25));
  expect(terminals.open("p1", "/repo", { cols: 80, rows: 24 }).backlog).toBe("x".repeat(10));
});

test("a shell that exits is reported, and the next open starts a new one", () => {
  const { terminals, ptys, events } = setup();
  terminals.open("p1", "/repo", { cols: 80, rows: 24 });
  ptys[0]!.exit(0);
  expect(events.at(-1)).toEqual({ event: "terminal:exit", payload: { id: "p1:1", exitCode: 0 } });
  terminals.write("p1:1", "ignored");
  expect(ptys[0]!.written).toEqual([]);
  const next = terminals.open("p1", "/repo", { cols: 80, rows: 24 });
  expect(next).toEqual({ id: "p1:2", cwd: "/repo", backlog: "", seq: 0 });
  expect(ptys).toHaveLength(2);
});

test("restart kills the shell quietly and starts another; late output from the old one is dropped", () => {
  const { terminals, ptys, events } = setup();
  terminals.open("p1", "/repo", { cols: 80, rows: 24 });
  const next = terminals.restart("p1", "/repo", { cols: 80, rows: 24 });
  expect(ptys[0]!.killed).toBe(true);
  expect(next.id).toBe("p1:2");
  ptys[0]!.output("late");
  expect(events).toEqual([]);
});

test("closeAll kills every shell", () => {
  const { terminals, ptys } = setup();
  terminals.open("p1", "/a", { cols: 80, rows: 24 });
  terminals.open("p2", "/b", { cols: 80, rows: 24 });
  terminals.closeAll();
  expect(ptys.map((p) => p.killed)).toEqual([true, true]);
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
  expect(setPane({ board: true, chat: false, terminal: false, code: false, github: false }, "board", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
  expect(setPane({ board: false, chat: true, terminal: false, code: false, github: false }, "chat", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
  expect(setPane({ board: true, chat: true, terminal: false, code: false, github: false }, "board", false)).toEqual({ board: false, chat: true, terminal: false, code: false, github: false });
  expect(setPane({ board: true, chat: false, terminal: false, code: true, github: false }, "board", false)).toEqual({ board: false, chat: false, terminal: false, code: true, github: false });
  expect(setPane({ board: false, chat: false, terminal: false, code: false, github: true }, "github", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
  expect(setPane({ board: false, chat: false, terminal: false, code: true, github: false }, "code", false)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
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
  expect(loadPanes(storage)).toEqual({ board: true, chat: true, terminal: false, code: false, github: false });
  store.set("kban.chatOpen", "0");
  expect(loadPanes(storage)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
  store.set("kban.panes", JSON.stringify({ board: false, chat: false, terminal: true, code: false, github: false }));
  expect(loadPanes(storage)).toEqual({ board: false, chat: false, terminal: true, code: false, github: false });
  store.set("kban.panes", JSON.stringify({ board: false, chat: false, terminal: false, code: false, github: false }));
  expect(loadPanes(storage)).toEqual({ board: true, chat: false, terminal: false, code: false, github: false });
  store.set("kban.panes", "{not json");
  expect(loadPanes(storage)).toEqual({ board: true, chat: true, terminal: false, code: false, github: false });
});
