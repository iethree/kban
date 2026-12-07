import { expect, test } from "bun:test";
import { pathInside, vscodeUrl } from "../src/main/editor";

test("vscodeUrl opens an absolute path, with each part of it encoded", () => {
  expect(vscodeUrl("/Users/me/projects/kanban")).toBe("vscode://file/Users/me/projects/kanban");
  expect(vscodeUrl("/Users/me/My Projects/a#b?c")).toBe("vscode://file/Users/me/My%20Projects/a%23b%3Fc");
  expect(() => vscodeUrl("projects/kanban")).toThrow();
});

test("pathInside allows the repository and paths in it, including its worktrees, and nothing else", () => {
  expect(pathInside("/repo")).toBe("/repo");
  expect(pathInside("/repo", "src/a.ts")).toBe("/repo/src/a.ts");
  expect(pathInside("/repo", ".git/kban-worktrees/98-x")).toBe("/repo/.git/kban-worktrees/98-x");
  expect(pathInside("/repo", "..")).toBeNull();
  expect(pathInside("/repo", "../repo-other")).toBeNull();
  expect(pathInside("/repo", "/etc")).toBeNull();
  expect(pathInside("/repo", "src/../../etc")).toBeNull();
});
