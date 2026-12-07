import { describe, expect, test } from "bun:test";
import { shouldReveal } from "../src/main/open-path";

describe("shouldReveal", () => {
  const file = { isDirectory: false, mode: 0o644 };
  const dir = { isDirectory: true, mode: 0o755 };
  test("opens documents and plain folders", () => {
    expect(shouldReveal("/r/README.md", file)).toBe(false);
    expect(shouldReveal("/r/src/index.ts", file)).toBe(false);
    expect(shouldReveal("/r/src", dir)).toBe(false);
  });
  test("shows apps, scripts, installers and executables in the Finder", () => {
    expect(shouldReveal("/r/build/Evil.app", dir)).toBe(true);
    expect(shouldReveal("/r/run.command", file)).toBe(true);
    expect(shouldReveal("/r/SETUP.PKG", file)).toBe(true);
    expect(shouldReveal("/r/link.webloc", file)).toBe(true);
    expect(shouldReveal("/r/bin/tool", { isDirectory: false, mode: 0o755 })).toBe(true);
  });
});
