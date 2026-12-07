import { expect, test } from "bun:test";
import { folderFeed, githubFeed, parseBuildInfo } from "../src/main/build-info";

test("reads the update feed the packaging script records", () => {
  const updates = githubFeed("o/r", "desktop-v");
  expect(updates).toEqual({
    latest: "https://github.com/o/r/releases/latest/download/latest-mac.yml",
    files: "https://github.com/o/r/releases/download/desktop-v{version}/",
    page: "https://github.com/o/r/releases/tag/desktop-v{version}",
  });
  expect(parseBuildInfo(JSON.stringify({ name: "kban", kban: { updates } }))).toEqual({ updates });
});

test("a folder feed finds everything in the folder", () => {
  for (const url of ["https://example.com/kban", "https://example.com/kban/"]) {
    expect(folderFeed(url)).toEqual({
      latest: "https://example.com/kban/latest-mac.yml",
      files: "https://example.com/kban/",
      page: "https://example.com/kban/kban-{version}-arm64.dmg",
    });
  }
});

test("older builds and bad input have no feed", () => {
  for (const text of [
    JSON.stringify({ name: "kban" }),
    JSON.stringify({ kban: { signed: false, download: "https://github.com/o/r/releases/tag/desktop-v{version}" } }),
    "not json",
    "null",
    JSON.stringify({ kban: { updates: { latest: 3 } } }),
  ]) {
    expect(parseBuildInfo(text)).toEqual({ updates: null });
  }
});

test("only https feeds are used", () => {
  const feed = githubFeed("o/r", "desktop-v");
  for (const bad of [
    { ...feed, latest: "http://example.com/latest-mac.yml" },
    { ...feed, files: "file:///tmp/" },
    { ...feed, page: "javascript:alert(1)" },
    { ...feed, files: "https://example.com/no-slash" },
  ]) {
    expect(parseBuildInfo(JSON.stringify({ kban: { updates: bad } }))).toEqual({ updates: null });
  }
});
