import { expect, test } from "bun:test";
import type { TerminalAttach } from "../src/ipc/terminal";
import { addTab, closeTab, keyOfShell, NO_TABS, OutputRouter, replaceShell, selectTab, shellExited, tabsFromList, type TabsState } from "../src/renderer/terminal/tabs";

const shell = (id: string, number = 1, extra: Partial<TerminalAttach> = {}): TerminalAttach => ({ id, number, cwd: "/repo", backlog: "", seq: 0, exitCode: null, ...extra });
const keys = (state: TabsState) => state.tabs.map((t) => t.key);

test("the pane's tabs come from main's list, showing the last shown shell if it's still there", () => {
  const list = [shell("p:1", 1), shell("p:2", 2), shell("p:3", 3)];
  expect(tabsFromList(list, "p:2")).toMatchObject({ active: "p:2" });
  expect(keys(tabsFromList(list, null))).toEqual(["p:1", "p:2", "p:3"]);
  expect(tabsFromList(list, null).active).toBe("p:3");
  expect(tabsFromList(list, "gone").active).toBe("p:3");
  expect(tabsFromList([], "p:1")).toEqual(NO_TABS);
});

test("a new tab goes at the end and is shown; adding the same shell twice doesn't add a second tab", () => {
  let state = addTab(NO_TABS, shell("p:1"));
  state = addTab(state, shell("p:2", 2));
  expect(keys(state)).toEqual(["p:1", "p:2"]);
  expect(state.active).toBe("p:2");
  state = addTab(selectTab(state, "p:1"), shell("p:2", 2));
  expect(keys(state)).toEqual(["p:1", "p:2"]);
  expect(state.active).toBe("p:2");
});

test("clicking a tab shows it; an unknown tab changes nothing", () => {
  const state = tabsFromList([shell("p:1"), shell("p:2", 2)], null);
  expect(selectTab(state, "p:1").active).toBe("p:1");
  expect(selectTab(state, "nope")).toBe(state);
});

test("closing the shown tab shows the one after it, or the one before if it was last", () => {
  const state = tabsFromList([shell("a"), shell("b", 2), shell("c", 3)], "b");
  expect(closeTab(state, "b")).toMatchObject({ active: "c" });
  expect(keys(closeTab(state, "b"))).toEqual(["a", "c"]);
  expect(closeTab(selectTab(state, "c"), "c").active).toBe("b");
  // Closing another tab keeps the shown one.
  expect(closeTab(state, "a").active).toBe("b");
  expect(closeTab(state, "nope")).toBe(state);
});

test("closing the last tab leaves none", () => {
  const state = closeTab(addTab(NO_TABS, shell("a")), "a");
  expect(state).toEqual({ tabs: [], active: null });
});

test("a shell started again stays in its tab, under the same key, so the tab's terminal stays mounted", () => {
  let state = tabsFromList([shell("a"), shell("b", 2)], "b");
  state = shellExited(state, "b", 1);
  expect(state.tabs[1]!.shell.exitCode).toBe(1);
  state = replaceShell(state, "b", shell("c", 2));
  expect(keys(state)).toEqual(["a", "b"]);
  expect(state.active).toBe("b");
  expect(state.tabs[1]!.shell).toMatchObject({ id: "c", exitCode: null });
  expect(keyOfShell(state, "c")).toBe("b");
  expect(keyOfShell(state, "b")).toBeNull();
  // The old shell's exit, if it comes late, doesn't touch the tab.
  expect(shellExited(state, "b", 0)).toBe(state);
});

test("output goes to the tab showing its shell, skipping what's already in the backlog", () => {
  const router = new OutputRouter();
  const a: string[] = [];
  const b: string[] = [];
  router.attach("a", 2, (d) => a.push(d));
  router.attach("b", 0, (d) => b.push(d));
  router.push({ id: "a", seq: 2, data: "old" });
  router.push({ id: "a", seq: 3, data: "new" });
  router.push({ id: "b", seq: 1, data: "hi" });
  router.push({ id: "a", seq: 3, data: "again" });
  expect(a).toEqual(["new"]);
  expect(b).toEqual(["hi"]);
});

test("output that comes before its tab attaches is held for it; a detached tab gets nothing more", () => {
  const router = new OutputRouter();
  router.push({ id: "a", seq: 1, data: "in backlog" });
  router.push({ id: "a", seq: 2, data: "early" });
  router.push({ id: "other", seq: 1, data: "x" });
  const got: string[] = [];
  const detach = router.attach("a", 1, (d) => got.push(d));
  expect(got).toEqual(["early"]);
  router.push({ id: "a", seq: 3, data: "later" });
  detach();
  router.push({ id: "a", seq: 4, data: "unseen" });
  expect(got).toEqual(["early", "later"]);
  // Attaching again (a pane that opens again) starts from the backlog it was given.
  const again: string[] = [];
  router.attach("a", 4, (d) => again.push(d));
  expect(again).toEqual([]);
});

test("a stale detach doesn't remove a newer attachment for the same shell", () => {
  const router = new OutputRouter();
  const first: string[] = [];
  const second: string[] = [];
  const detachFirst = router.attach("a", 0, (d) => first.push(d));
  router.attach("a", 0, (d) => second.push(d));
  detachFirst();
  router.push({ id: "a", seq: 1, data: "x" });
  expect(first).toEqual([]);
  expect(second).toEqual(["x"]);
});

test("held output for a shell that closed is dropped", () => {
  const router = new OutputRouter();
  router.push({ id: "a", seq: 1, data: "x" });
  router.forget("a");
  const got: string[] = [];
  router.attach("a", 0, (d) => got.push(d));
  expect(got).toEqual([]);
});
