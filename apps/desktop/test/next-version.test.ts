import { expect, test } from "bun:test";
import { nextVersion } from "../scripts/next-version";

test("the first release is package.json's version", () => {
  expect(nextVersion("0.1.0", [])).toBe("0.1.0");
  expect(nextVersion("0.1.0", ["v3.0.0", "web-2024"])).toBe("0.1.0");
});

test("later releases bump the patch of the newest tag", () => {
  expect(nextVersion("0.1.0", ["desktop-v0.1.0"])).toBe("0.1.1");
  expect(nextVersion("0.1.0", ["desktop-v0.1.9", "desktop-v0.1.10", "desktop-v0.1.2"])).toBe("0.1.11");
});

test("raising package.json's version starts a new series", () => {
  expect(nextVersion("0.2.0", ["desktop-v0.1.14"])).toBe("0.2.0");
  expect(nextVersion("1.0.0", ["desktop-v0.9.3"])).toBe("1.0.0");
  expect(nextVersion("0.2.0", ["desktop-v0.2.0", "desktop-v0.1.14"])).toBe("0.2.1");
});

test("ignores tags that aren't plain versions", () => {
  expect(nextVersion("0.1.0", ["desktop-v0.1.4", "desktop-vnext", "desktop-v0.2.0-beta.1"])).toBe("0.1.5");
});

test("rejects a package.json version it can't bump", () => {
  expect(() => nextVersion("1.0", [])).toThrow();
});
