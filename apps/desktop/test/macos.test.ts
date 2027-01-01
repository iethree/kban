// CI runs just this file alongside packaging on macOS. Keep portable tests in the Linux suite.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { download, swapScript } from "../src/main/updates";

const mac = process.platform === "darwin";

test.if(mac)("signing, notarization, verification and cleanup with fake credentials", async () => {
  await $`${join(import.meta.dir, "../scripts/test-signing.sh")}`;
}, 60_000);

// --- Downloading and swapping, against a real zip of a signed bundle (codesign and ditto are macOS's) ---

const work = await mkdtemp(join(tmpdir(), "kban-update-test-"));

async function fakeApp(dir: string, marker: string): Promise<string> {
  const app = join(dir, "kban.app");
  await mkdir(join(app, "Contents/MacOS"), { recursive: true });
  await mkdir(join(app, "Contents/Resources"), { recursive: true });
  await $`cp /usr/bin/true ${join(app, "Contents/MacOS/kban")}`;
  await writeFile(
    join(app, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>kban</string>
<key>CFBundleIdentifier</key><string>dev.kban.test</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`,
  );
  await writeFile(join(app, "Contents/Resources/marker"), marker);
  await $`codesign --force --sign - ${app}`.quiet();
  return app;
}

let zipBytes = new Uint8Array();
let sha512 = "";
let zipUrl = "";
if (mac) {
  const built = await fakeApp(join(work, "build"), "new");
  const zip = join(work, "update.zip");
  await $`ditto -c -k --keepParent ${built} ${zip}`;
  zipBytes = new Uint8Array(await readFile(zip));
  sha512 = createHash("sha512").update(zipBytes).digest("base64");
  const releases = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(zipBytes) });
  afterAll(() => releases.stop(true));
  zipUrl = `http://127.0.0.1:${releases.port}/update.zip`;
}

test.if(mac)("a download that matches its checksum and signature unpacks to the app", async () => {
  const progress: number[] = [];
  const app = await download(zipUrl, { url: "update.zip", sha512, size: zipBytes.length }, (f) => progress.push(f));
  expect(app.endsWith("kban.app")).toBe(true);
  expect(await readFile(join(app, "Contents/Resources/marker"), "utf8")).toBe("new");
  expect(progress.at(-1)).toBe(1);
});

test.if(mac)("a download that doesn't match its checksum is refused", async () => {
  await expect(download(zipUrl, { url: "update.zip", sha512: "AAAA", size: zipBytes.length }, () => {})).rejects.toThrow(/checksum/);
});

test.if(mac)("the swap replaces the bundle once the app has exited, and keeps nothing behind", async () => {
  const installed = await fakeApp(join(work, "Applications"), "old");
  const update = await download(zipUrl, { url: "update.zip", sha512, size: zipBytes.length }, () => {});
  // A process that's already gone stands in for the quitting app; `open` is stubbed so the test doesn't launch anything.
  const script = swapScript().replaceAll('open "$bundle"', "true");
  await $`/bin/sh -c ${script} swap 999999 ${installed} ${update}`;
  expect(await readFile(join(installed, "Contents/Resources/marker"), "utf8")).toBe("new");
  expect(await Bun.file(`${installed}.previous/Contents/Resources/marker`).exists()).toBe(false);
});
