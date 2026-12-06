import { expect, test } from "bun:test";
import { claudeCandidates, findClaude } from "../src/main/claude-cli";

test("looks on PATH first, then where Claude Code's installers put it", () => {
  expect(claudeCandidates("/usr/bin:/opt/homebrew/bin:", "/Users/me")).toEqual([
    "/usr/bin/claude",
    "/opt/homebrew/bin/claude",
    "/Users/me/.local/bin/claude",
    "/Users/me/.claude/local/claude",
    "/usr/local/bin/claude",
  ]);
});

test("finds the first claude that can run, or nothing", () => {
  expect(findClaude("/usr/bin", "/Users/me", (p) => p.startsWith("/Users/me/"))).toBe("/Users/me/.local/bin/claude");
  expect(findClaude("/usr/bin", "/Users/me", () => false)).toBeNull();
});
