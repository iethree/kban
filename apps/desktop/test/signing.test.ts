import { expect, test } from "bun:test";
import { $ } from "bun";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { writeUpdateMetadata } from "../scripts/update-metadata";
import { parseLatestYml, zipFor } from "../src/main/updates";

test.if(process.platform === "darwin")("signing, notarization, verification and cleanup with fake credentials", async () => {
  await $`${join(import.meta.dir, "../scripts/test-signing.sh")}`;
}, 60_000);

test("the updater and both blockmaps describe the final bytes after stapling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kban-metadata-"));
  try {
    const zip = "kban-1.2.3-arm64-mac.zip";
    const dmg = "kban-1.2.3-arm64.dmg";
    await Bun.write(join(dir, zip), "stapled app");
    await Bun.write(join(dir, dmg), "image");
    await writeUpdateMetadata(dir, "1.2.3");
    const oldMap = await Bun.file(join(dir, dmg + ".blockmap")).bytes();
    await Bun.write(join(dir, dmg), "image with ticket");
    await writeUpdateMetadata(dir, "1.2.3");

    const text = await Bun.file(join(dir, "latest-mac.yml")).text();
    const release = parseLatestYml(text);
    expect(release.version).toBe("1.2.3");
    expect(release.files.map((f) => f.url)).toEqual([zip, dmg]);
    expect(zipFor(release, "arm64")?.url).toBe(zip);
    expect(Bun.YAML.parse(text)).toMatchObject({ path: zip, sha512: release.files[0]!.sha512 });
    for (const file of release.files) {
      const bytes = await Bun.file(join(dir, file.url)).bytes();
      expect(file.sha512).toBe(createHash("sha512").update(bytes).digest("base64"));
      expect(file.size).toBe(bytes.length);
      const map = await Bun.file(join(dir, file.url + ".blockmap")).bytes();
      expect(JSON.parse(gunzipSync(map).toString()).files[0].sizes).toEqual([bytes.length]);
      if (file.url === dmg) expect(map).not.toEqual(oldMap);
    }
    await expect(writeUpdateMetadata(dir, "1.2.4")).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
