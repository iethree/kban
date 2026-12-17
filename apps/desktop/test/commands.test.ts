import { expect, test } from "bun:test";
import { loadCommands, removeFolder, saveCommands, swap, type Library } from "../src/renderer/commands";

function storage(initial: string | null = null) {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? initial, setItem: (key: string, value: string) => data.set(key, value) };
}

const library: Library = {
  folders: [{ id: "a", name: "Reviews" }, { id: "b", name: "Git" }],
  commands: [
    { id: "1", name: "Review", prompt: "Review\nthis branch", folderId: "a", starred: true },
    { id: "2", name: "Status", prompt: "Show status", folderId: "b", starred: false },
    { id: "3", name: "Audit", prompt: "Check test coverage", folderId: "a", starred: true },
  ],
};

test("saved commands replace the examples even when the user deletes every command", () => {
  const store = storage();
  expect(loadCommands(store).commands.map((c) => c.name)).toEqual(["Code review", "Open PR"]);
  saveCommands(store, library);
  expect(loadCommands(store)).toEqual(library);
  saveCommands(store, { folders: [], commands: [] });
  expect(loadCommands(store)).toEqual({ folders: [], commands: [] });
});

test("bad storage is tolerated, salvaging valid prompts once and keeping orphans visible", () => {
  expect(loadCommands(storage("{"))).toEqual(loadCommands(storage()));
  expect(loadCommands(storage('{"folders":1}'))).toEqual(loadCommands(storage()));
  const first = library.commands[0]!;
  const raw = { folders: [null], commands: [null, 3, {}, first, first, { ...first, id: "4", prompt: " " }] };
  expect(loadCommands(storage(JSON.stringify(raw)))).toEqual({ folders: [], commands: [{ ...first, folderId: null }] });
});

test("reordering visible neighbours preserves other items and the original library", () => {
  const { commands, folders } = library;
  expect(swap(commands, commands[2]!, commands[0]!).map((c) => c.id)).toEqual(["3", "2", "1"]);
  expect(commands.map((c) => c.id)).toEqual(["1", "2", "3"]);
  expect(swap(folders, folders[0]!, folders[1]!)).toEqual([folders[1]!, folders[0]!]);
});

test("deleting a folder keeps its prompts and stars at the top level", () => {
  const next = removeFolder(library, "a");
  expect(next.folders).toEqual([library.folders[1]!]);
  expect(next.commands.map((c) => c.folderId)).toEqual([null, "b", null]);
  expect(next.commands[0]?.starred).toBe(true);
});
