// Only run after stapling. Use electron-builder's blockmap writer and the same
// latest-mac.yml format that already-installed copies of kban understand.
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap";
import { join } from "node:path";
import { parseLatestYml, zipFor } from "../src/main/updates";

export async function writeUpdateMetadata(dir: string, version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version");
  const base = `kban-${version}-arm64`;
  const files = [];
  for (const url of [`${base}-mac.zip`, `${base}.dmg`]) {
    const file = join(dir, url);
    const { sha512, size } = await buildBlockMap(file, "gzip", `${file}.blockmap`);
    files.push({ url, sha512, size });
  }
  const zip = files[0]!;
  const yaml = [
    `version: ${version}`,
    "files:",
    ...files.flatMap((f) => [`  - url: ${f.url}`, `    sha512: ${f.sha512}`, `    size: ${f.size}`]),
    `path: ${zip.url}`,
    `sha512: ${zip.sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    "",
  ].join("\n");
  if (zipFor(parseLatestYml(yaml), "arm64")?.sha512 !== zip.sha512) throw new Error("Unreadable update feed");
  await Bun.write(join(dir, "latest-mac.yml"), yaml);
}

if (import.meta.main) await writeUpdateMetadata("release/downloads", process.argv[2] ?? "");
