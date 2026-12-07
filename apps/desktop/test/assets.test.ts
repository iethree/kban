import { expect, test } from "bun:test";
import { rendererCsp, resolveAsset } from "../src/main/assets";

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

test("the pages connect nowhere and show images only from the app and the boards' servers", () => {
  const csp = rendererCsp(["https://kban.example", "https://kban.example/p/x", "http://localhost:8787", "javascript:alert(1)", "not a url"]);
  const directives = Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
  expect(directives["img-src"]).toEqual(["'self'", "data:", "https://kban.example", "http://localhost:8787"]);
  expect(directives["connect-src"]).toEqual(["'self'"]);
  expect(directives["script-src"]).toEqual(["'self'"]);
  expect(csp).not.toContain("https:;");
  expect(directives["object-src"]).toEqual(["'none'"]);
});
