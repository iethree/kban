import { expect, test } from "bun:test";
import { resolveAsset } from "../src/main/assets";

const root = "/app/dist/renderer";

test("serves built files with their content type", () => {
  expect(resolveAsset(root, "app://kban/chunk-abc.js")).toEqual({ path: `${root}/chunk-abc.js`, type: "text/javascript; charset=utf-8" });
  expect(resolveAsset(root, "app://kban/fonts/inter-latin.woff2")?.type).toBe("font/woff2");
});

test("app routes get index.html", () => {
  expect(resolveAsset(root, "app://kban/")?.path).toBe(`${root}/index.html`);
  expect(resolveAsset(root, "app://kban/projects/abc/docs")?.path).toBe(`${root}/index.html`);
});

test("refuses paths outside the renderer folder and other hosts", () => {
  expect(resolveAsset(root, "app://kban/..%2F..%2Fmain.cjs")).toBeNull();
  // The URL parser resolves dot segments first, so these can't climb out either.
  expect(resolveAsset(root, "app://kban/%2e%2e/%2e%2e/etc/passwd.txt")?.path).toBe(`${root}/etc/passwd.txt`);
  expect(resolveAsset(root, "app://other/index.html")).toBeNull();
  expect(resolveAsset(root, "app://kban/%E0%A4%A.js")).toBeNull();
});
