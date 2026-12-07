import { expect, test } from "bun:test";
import type { WorktreeView } from "../src/ipc/worktrees";
import { deleteDialog } from "../src/main/worktrees-ipc";
import { ago, cleanUpSummary, worktreeTags, worktreeTitle } from "../src/renderer/worktree-labels";

const view = (over: Partial<WorktreeView> = {}): WorktreeView => ({
  id: "branch:kban/7-fix",
  kind: "card",
  path: "/r/.git/kban-worktrees/7-fix",
  onDisk: true,
  branch: "kban/7-fix",
  target: "main",
  card: { number: 7, id: "c7", title: "Fix it", state: "done" },
  commits: 0,
  dirty: false,
  inUse: false,
  createdAt: 1,
  lastUsedAt: 2,
  landedAt: null,
  removable: true,
  keptBecause: null,
  deletable: false,
  ...over,
});

test("rows are named by their card, or by what kind of leftover they are", () => {
  expect(worktreeTitle(view())).toBe("#7 Fix it");
  expect(worktreeTitle(view({ card: { number: 7, id: null, title: null, state: "deleted" } }))).toBe("#7");
  expect(worktreeTitle(view({ kind: "stray", card: null, branch: null }))).toBe("Detached worktree");
  expect(worktreeTitle(view({ kind: "folder", card: null, branch: null }))).toBe("Folder git doesn't know");
});

test("tags say whether it's in use, its card's state and what it holds", () => {
  expect(worktreeTags(view()).map((t) => t.label)).toEqual(["Card done", "Nothing unlanded"]);
  expect(worktreeTags(view({ inUse: true, card: { number: 7, id: "c7", title: "x", state: "open" }, commits: 2, dirty: true })).map((t) => t.label)).toEqual([
    "In use",
    "Card open",
    "2 unlanded commits",
    "Uncommitted changes",
  ]);
  expect(worktreeTags(view({ onDisk: false, landedAt: 5 })).map((t) => t.label)).toEqual(["Card done", "Branch only", "Landed"]);
});

test("times and clean-up results read as sentences", () => {
  expect(ago(1_000, 30_000)).toBe("just now");
  expect(ago(0, 5 * 60_000)).toBe("5 min ago");
  expect(ago(0, 86_400_000)).toBe("1 day ago");
  expect(cleanUpSummary({ removed: ["a", "b"], kept: [] })).toBe("Removed 2.");
  expect(cleanUpSummary({ removed: [], kept: [{ id: "a", reason: "A worker is using it." }, { id: "b", reason: "A worker is using it." }] })).toBe(
    "Nothing to remove. Kept 2: A worker is using it.",
  );
});

test("the delete confirmation says what would be lost and where it's kept", () => {
  const words = deleteDialog(view({ commits: 1, dirty: true, removable: false, deletable: true }));
  expect(words.message).toBe("Delete the worktree for #7 Fix it?");
  expect(words.detail).toContain("It has 1 commit that hasn't landed and uncommitted changes.");
  expect(words.detail).toContain("its branch kban/7-fix will be deleted");
  expect(words.detail).toContain("refs/kban/archive/ for 30 days (uncommitted changes are committed there first)");
  expect(deleteDialog(view({ kind: "folder", card: null, branch: null })).message).toContain("to the Trash");
});
