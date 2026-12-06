import { expect, test } from "bun:test";
import type { FolderInfo } from "../src/ipc/contract";
import { planFolders, planRequest } from "../src/renderer/add-projects";

const folder = (name: string, extra: Partial<FolderInfo> = {}): FolderInfo => ({
  path: `/repos/${name}`,
  name,
  isGitRepo: true,
  link: null,
  alreadyAdded: false,
  ...extra,
});

test("linked folders connect, other repositories get a new board, the rest are skipped", () => {
  const plans = planFolders([
    folder("linked", { link: { project: "https://kban.dev/p/x", hasKey: true } }),
    folder("fresh"),
    folder("notes", { isGitRepo: false }),
    folder("old", { alreadyAdded: true }),
    folder("fresh"),
  ]);
  expect(plans.map((p) => p.action)).toEqual(["link-file", "new", "skip", "skip", "skip"]);
  expect(plans.filter((p) => p.action === "skip").map((p) => (p as { reason: string }).reason)).toEqual([
    "Not a git repository",
    "Already in the app",
    "Picked twice",
  ]);
});

test("requests carry the board name, falling back to the folder's name", () => {
  const [linked, fresh, skipped] = planFolders([
    folder("linked", { link: { project: "https://kban.dev/p/x", hasKey: false } }),
    folder("fresh"),
    folder("notes", { isGitRepo: false }),
  ]);
  expect(planRequest(linked!)).toEqual({ path: "/repos/linked" });
  expect(planRequest(fresh!)).toEqual({ path: "/repos/fresh", newTitle: "fresh" });
  expect(planRequest({ ...fresh!, action: "new", title: "  " } as never)).toEqual({ path: "/repos/fresh", newTitle: "fresh" });
  expect(planRequest(skipped!)).toBeNull();
});
