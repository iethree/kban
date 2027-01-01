import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubFeed } from "../src/main/build-info";
import { fileUrl, forVersion, installTarget, isNewer, parseLatestYml, zipFor } from "../src/main/updates";

// As electron-builder writes it for kban (release/dist-mac/latest-mac.yml after `bun run package`).
const LATEST = `version: 0.1.7
files:
  - url: kban-0.1.7-arm64-mac.zip
    sha512: 5cCx6DygHnnRPdxFZRdnL4wF65lC8mt3aT9kp2XWUW6xtuZEvKt+3gVLiRx65i2VbHZP0HWrnkywAoNXBz/+eQ==
    size: 140932953
  - url: kban-0.1.7-arm64.dmg
    sha512: QUNMAXT2P6JaAdyLVXpzfec+YDu0LM6eaa6zCdX5FjbDfn8tgDx2S3+1Yxgz4p+q85PyWfAMR6TmWyukOr35iw==
    size: 145144460
path: kban-0.1.7-arm64-mac.zip
sha512: 5cCx6DygHnnRPdxFZRdnL4wF65lC8mt3aT9kp2XWUW6xtuZEvKt+3gVLiRx65i2VbHZP0HWrnkywAoNXBz/+eQ==
releaseDate: '2026-10-26T22:49:33.467Z'
`;

test("latest-mac.yml gives the version and every file with its hash and size", () => {
  const release = parseLatestYml(LATEST);
  expect(release.version).toBe("0.1.7");
  expect(release.files.map((f) => f.url)).toEqual(["kban-0.1.7-arm64-mac.zip", "kban-0.1.7-arm64.dmg"]);
  expect(release.files[0]).toEqual({
    url: "kban-0.1.7-arm64-mac.zip",
    sha512: "5cCx6DygHnnRPdxFZRdnL4wF65lC8mt3aT9kp2XWUW6xtuZEvKt+3gVLiRx65i2VbHZP0HWrnkywAoNXBz/+eQ==",
    size: 140932953,
  });
});

test("a latest-mac.yml without a version is refused", () => {
  expect(() => parseLatestYml("files: []\n")).toThrow(/no version/);
});

test("the zip is chosen by architecture, never the dmg", () => {
  const release = parseLatestYml(LATEST);
  expect(zipFor(release, "arm64")?.url).toBe("kban-0.1.7-arm64-mac.zip");
  expect(zipFor(release, "x64")).toBeUndefined();
  expect(zipFor({ version: "1.0.0", files: [{ url: "kban-1.0.0-x64.zip", sha512: "x", size: 1 }] }, "x64")?.url).toBe("kban-1.0.0-x64.zip");
});

test("versions compare numerically, part by part", () => {
  expect(isNewer("0.1.10", "0.1.9")).toBe(true);
  expect(isNewer("0.2.0", "0.1.99")).toBe(true);
  expect(isNewer("1.0.0", "0.9.9")).toBe(true);
  expect(isNewer("0.1.7", "0.1.7")).toBe(false);
  expect(isNewer("0.1.6", "0.1.7")).toBe(false);
  expect(isNewer("v0.1.8", "0.1.7")).toBe(true);
});

test("a release's files and page come from the feed's templates", () => {
  const feed = githubFeed("o/r", "desktop-v");
  const [zip] = parseLatestYml(LATEST).files;
  expect(fileUrl(feed, "0.1.7", zip!)).toBe("https://github.com/o/r/releases/download/desktop-v0.1.7/kban-0.1.7-arm64-mac.zip");
  expect(forVersion(feed.page, "0.1.7")).toBe("https://github.com/o/r/releases/tag/desktop-v0.1.7");
});

test("an app on its disk image, or translocated, can't update itself", async () => {
  expect(await installTarget("/Volumes/kban/kban.app/Contents/MacOS/kban")).toEqual({ problem: expect.stringMatching(/Applications/) });
  expect(await installTarget("/private/var/folders/x/AppTranslocation/ABC/d/kban.app/Contents/MacOS/kban")).toEqual({
    problem: expect.stringMatching(/Applications/),
  });
  expect(await installTarget("/usr/local/bin/kban")).toEqual({ problem: expect.stringMatching(/bundle/) });
});

test("an app in a folder the user can write to can update itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kban-target-"));
  expect(await installTarget(join(dir, "kban.app/Contents/MacOS/kban"))).toEqual({ bundle: join(dir, "kban.app") });
});
