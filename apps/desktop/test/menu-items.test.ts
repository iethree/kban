import { describe, expect, test } from "bun:test";
import type { AgentStatus, ContextMenuItem, SessionRecord } from "../src/ipc/contract";
import type { Card, Column } from "@kban/shared/types";
import { cardMenu, columnMenu, nativeMenu, sessionMenu, type MenuEntries } from "../src/renderer/menu-items";

const labels = (items: ContextMenuItem[]) => items.map((i) => ("type" in i ? "-" : i.label));
const noop = () => {};

describe("nativeMenu", () => {
  test("gives each action an id and runs it when that id comes back", () => {
    const ran: string[] = [];
    const { items, actions } = nativeMenu([
      { label: "A", action: () => ran.push("a") },
      { label: "Sub", submenu: [{ label: "B", action: () => ran.push("b") }] },
    ]);
    const a = items[0] as { id: string };
    const b = (items[1] as { submenu: { id: string }[] }).submenu[0]!;
    actions.get(b.id)!();
    actions.get(a.id)!();
    expect(ran).toEqual(["b", "a"]);
  });

  test("drops falsy entries and stray separators", () => {
    const entries: MenuEntries = ["separator", { label: "A" }, false, "separator", null, "separator", { label: "B", enabled: false }, "separator", undefined];
    const { items } = nativeMenu(entries);
    expect(labels(items)).toEqual(["A", "-", "B"]);
    expect(items[2]).toEqual({ label: "B", enabled: false });
    expect(nativeMenu(["separator", false]).items).toEqual([]);
  });
});

const card = (over: Partial<Card> = {}): Card => ({
  id: "c1",
  number: 7,
  title: "Fix it",
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const columns: Column[] = [
  { id: "todo", name: "To do", cardIds: ["c1"] },
  { id: "done", name: "Done", cardIds: [] },
];

describe("cardMenu", () => {
  const actions = { open: noop, startAgent: noop, showAgent: noop, move: noop, copyNumber: noop, delete: noop };

  test("lists the usual actions, with the card's column checked under Move To", () => {
    const { items } = nativeMenu(cardMenu(card(), columns[0]!, columns, actions));
    expect(labels(items)).toEqual(["Open Card", "Start Agent", "-", "Move To", "Copy Card Number (#7)", "-", "Delete Card…"]);
    const move = items[3] as { submenu: { label: string; checked: boolean; enabled?: boolean }[] };
    expect(move.submenu).toMatchObject([
      { label: "To do", checked: true, enabled: false },
      { label: "Done", checked: false },
    ]);
  });

  test("a card with an agent offers its session instead of a new one", () => {
    const run = { agent: "claude", status: "running", updatedAt: 0 } as unknown as Card["run"];
    expect(labels(nativeMenu(cardMenu(card({ run }), columns[0]!, columns, actions)).items)).toContain("Show Agent Session");
    expect(labels(nativeMenu(cardMenu(card({ run }), columns[0]!, columns, actions)).items)).not.toContain("Start Agent");
  });

  test("a read-only board only opens and copies", () => {
    const { items } = nativeMenu(cardMenu(card(), columns[0]!, columns, { open: noop, copyNumber: noop }));
    expect(labels(items)).toEqual(["Open Card", "-", "Copy Card Number (#7)"]);
  });
});

describe("columnMenu", () => {
  test("lists moves disabled at the ends, and leaves out edits on a read-only board", () => {
    const { items } = nativeMenu(columnMenu(false, { addCard: noop, toggleCollapsed: noop, moveLeft: null, moveRight: noop, delete: noop }));
    expect(labels(items)).toEqual(["Add Card", "Collapse Column", "-", "Move Left", "Move Right", "-", "Delete Column…"]);
    expect(items[3]).toMatchObject({ enabled: false });
    expect(labels(nativeMenu(columnMenu(true, { toggleCollapsed: noop })).items)).toEqual(["Expand Column"]);
  });
});

describe("sessionMenu", () => {
  const session = { id: "s1", role: "worker" } as SessionRecord;
  const status = (over: Partial<AgentStatus>) => ({ live: true, state: "running", ...over }) as AgentStatus;
  const actions = { open: noop, interrupt: noop, stop: noop, copyId: noop };

  test("a running session can be interrupted or stopped", () => {
    expect(labels(nativeMenu(sessionMenu(session, status({}), actions)).items)).toEqual(["Open", "-", "Interrupt", "Stop Agent…", "-", "Copy Session ID"]);
    expect(labels(nativeMenu(sessionMenu({ ...session, role: "supervisor" }, status({ state: "idle" }), actions)).items)).toContain("Stop Supervisor…");
  });

  test("a finished one only opens", () => {
    expect(labels(nativeMenu(sessionMenu(session, status({ live: false, state: "idle" }), actions)).items)).toEqual(["Open", "-", "Copy Session ID"]);
    expect(labels(nativeMenu(sessionMenu(session, undefined, actions)).items)).toEqual(["Open", "-", "Copy Session ID"]);
  });
});
