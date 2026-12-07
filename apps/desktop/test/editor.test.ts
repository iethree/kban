import { expect, test } from "bun:test";
import { vscodeUrl } from "../src/main/editor";

test("vscodeUrl opens an absolute path, with each part of it encoded", () => {
  expect(vscodeUrl("/Users/me/projects/kanban")).toBe("vscode://file/Users/me/projects/kanban");
  expect(vscodeUrl("/Users/me/My Projects/a#b?c")).toBe("vscode://file/Users/me/My%20Projects/a%23b%3Fc");
  expect(() => vscodeUrl("projects/kanban")).toThrow();
});
