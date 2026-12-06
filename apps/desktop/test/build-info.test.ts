import { expect, test } from "bun:test";
import { downloadLink, parseBuildInfo } from "../src/main/build-info";

test("reads what the packaging script records", () => {
  const info = parseBuildInfo(
    JSON.stringify({ name: "kban", kban: { signed: false, download: "https://github.com/o/r/releases/tag/desktop-v{version}" } }),
  );
  expect(info).toEqual({ signed: false, download: "https://github.com/o/r/releases/tag/desktop-v{version}" });
  expect(downloadLink(info, "0.1.7")).toBe("https://github.com/o/r/releases/tag/desktop-v0.1.7");
  expect(parseBuildInfo(JSON.stringify({ kban: { signed: true, download: null } }))).toEqual({ signed: true, download: null });
});

test("older builds and bad input read as unsigned with no link", () => {
  for (const text of [JSON.stringify({ name: "kban" }), "not json", "null", JSON.stringify({ kban: { signed: "yes", download: 3 } })]) {
    const info = parseBuildInfo(text);
    expect(info).toEqual({ signed: false, download: null });
    expect(downloadLink(info, "1.0.0")).toBeNull();
  }
});

test("only https links are opened", () => {
  expect(parseBuildInfo(JSON.stringify({ kban: { download: "file:///etc/{version}" } })).download).toBeNull();
});
