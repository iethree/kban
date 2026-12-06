import { expect, test } from "bun:test";
import { normalizeChoice, normalizeModel, resolveChoice } from "../src/ipc/models";

test("the most specific level that picked something wins, for model and effort separately", () => {
  const session = { model: null, effort: "low" as const };
  const project = { model: "claude-sonnet-5-5", effort: "high" as const };
  const app = { model: "claude-opus-5-5", effort: "max" as const };
  expect(resolveChoice(session, project, app)).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
  expect(resolveChoice({ model: null, effort: null }, { model: null, effort: null })).toEqual({ model: null, effort: null });
});

test("model ids are checked; custom ids Claude Code may know pass", () => {
  expect(normalizeModel(" claude-opus-5-5 ")).toBe("claude-opus-5-5");
  expect(normalizeModel("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5[1m]");
  expect(normalizeModel("opus")).toBe("opus");
  expect(normalizeModel("")).toBeNull();
  expect(normalizeModel("a b")).toBeNull();
  expect(normalizeModel(42)).toBeNull();
});

test("a patch keeps what it doesn't mention", () => {
  expect(normalizeChoice({ effort: "medium" }, { model: "m", effort: null })).toEqual({ model: "m", effort: "medium" });
  expect(normalizeChoice({ model: null }, { model: "m", effort: "low" })).toEqual({ model: null, effort: "low" });
  expect(normalizeChoice("junk")).toEqual({ model: null, effort: null });
});
