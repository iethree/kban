import { expect, test } from "bun:test";
import { paletteActions, searchPalette } from "../src/renderer/palette";
import { PANES } from "../src/renderer/panes";

const projects = [{ id: "p", title: "Review tools" }];
const actions = paletteActions(projects, {
  panes: {
    board: { label: "Board" }, chat: { label: "Agents" }, terminal: { label: "Terminal" },
    code: { label: "Code" }, github: { label: "Pull requests" }, commands: { label: "Commands" },
  },
  commands: [{ id: "c", name: "Review", prompt: "Read the code", starred: false, folderId: null }],
  cards: [
    { id: "a", number: 123, title: "Restore view" },
    { id: "b", number: 2, title: "12" },
    { id: "c", number: 12, title: "Fix review" },
  ],
});
const search = (query: string) => searchPalette(actions, query);

test("global actions work without a board, and a project adds all layout panes", () => {
  expect(paletteActions([])).toEqual([{ kind: "Settings", label: "Open settings" }]);
  expect(paletteActions(projects).map((a) => a.label)).toEqual(["Review tools", "All projects", "Open settings"]);
  expect(search("   ")).toEqual(actions);
  expect(search("pane").filter((a) => a.kind === "Pane").map((a) => a.id)).toEqual([...PANES]);
  expect(search("chat")[0]).toMatchObject({ kind: "Pane", id: "chat" });
});

test("ranks exact, prefix, substring and ordered fuzzy matches across action types", () => {
  expect(search("  ReViEw ").map((a) => a.label)).toEqual(["Review", "Review tools", "Fix review", "Restore view"]);
  expect(search("plrq")[0]).toMatchObject({ kind: "Pane", id: "github" });
  expect(search("fxrvw")[0]).toMatchObject({ kind: "Card", id: "c" });
  expect(search("wvrixf")).toEqual([]);
});

test("exact card numbers outrank number prefixes and titles, with or without #", () => {
  expect(search("#").map((a) => a.kind)).toEqual(["Card", "Card", "Card"]);
  expect(search("12").map((a) => a.label)).toEqual(["Fix review", "Restore view", "12"]);
  expect(search("#12").map((a) => a.label)).toEqual(["Fix review", "Restore view"]);
  expect(search("#99")).toEqual([]);
});
