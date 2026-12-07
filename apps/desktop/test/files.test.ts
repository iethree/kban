import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilesApi } from "../src/ipc/files";
import { listDir, readPreview, registerFiles, resolveInRepo } from "../src/main/files";
import { formatSize, lineNumbers } from "../src/renderer/code/code";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kban-files-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const repo = join(tmp, "repo");
const outside = join(tmp, "secret.txt");
mkdirSync(join(repo, "src", "lib"), { recursive: true });
mkdirSync(join(repo, ".git", "kban-worktrees", "1"), { recursive: true });
writeFileSync(join(repo, ".git", "config"), "[core]\n");
writeFileSync(join(repo, "README.md"), "# Hello\n");
writeFileSync(join(repo, "src", "main.ts"), "export const a = 1;\n");
writeFileSync(join(repo, "src", "file10.ts"), "");
writeFileSync(join(repo, "src", "file9.ts"), "");
writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d]));
writeFileSync(join(repo, ".DS_Store"), "x");
writeFileSync(outside, "not yours");
symlinkSync(outside, join(repo, "escape.txt"));
symlinkSync(tmp, join(repo, "escape-dir"));
symlinkSync(join(repo, "src"), join(repo, "src-link"));
symlinkSync(join(repo, "missing"), join(repo, "broken"));

test("a folder lists folders first, then files by name, without .git or broken links", async () => {
  const root = await listDir(repo, "");
  expect(root.more).toBe(false);
  expect(root.entries).toEqual([
    { name: "escape-dir", path: "escape-dir", kind: "dir" },
    { name: "src", path: "src", kind: "dir" },
    { name: "src-link", path: "src-link", kind: "dir" },
    { name: "escape.txt", path: "escape.txt", kind: "file" },
    { name: "logo.png", path: "logo.png", kind: "file" },
    { name: "README.md", path: "README.md", kind: "file" },
  ]);
  expect((await listDir(repo, "src")).entries.map((e) => e.path)).toEqual(["src/lib", "src/file9.ts", "src/file10.ts", "src/main.ts"]);
  expect((await listDir(repo, "src-link")).entries.map((e) => e.path)).toContain("src-link/main.ts");
});

test("paths that leave the repository, or go into .git, are refused", async () => {
  for (const path of ["..", "../secret.txt", "src/../../secret.txt", outside, "escape.txt", "escape-dir", "escape-dir/secret.txt", ".git", ".git/config", "src/../.git/config", "a\0b"]) {
    await expect(resolveInRepo(repo, path)).rejects.toThrow();
  }
  expect(await resolveInRepo(repo, "")).toBe(repo);
  expect(await resolveInRepo(repo, "./src/../README.md")).toBe(join(repo, "README.md"));
  // A link inside the repository is fine; it's read from where it points.
  expect(await resolveInRepo(repo, "src-link/main.ts")).toBe(join(repo, "src", "main.ts"));
});

test("a repository opened through a symlink still reads its own files", async () => {
  const link = join(tmp, "repo-link");
  symlinkSync(repo, link);
  expect((await readPreview(link, "README.md")).text).toBe("# Hello\n");
  await expect(readPreview(link, "escape.txt")).rejects.toThrow();
});

test("files are read as text, binary files aren't sent, and large files are cut short", async () => {
  expect(await readPreview(repo, "src/main.ts")).toEqual({ path: "src/main.ts", size: 20, text: "export const a = 1;\n", truncated: false });
  expect(await readPreview(repo, "logo.png")).toEqual({ path: "logo.png", size: 8, text: null, truncated: false });
  expect(await readPreview(repo, "src/main.ts", 6)).toEqual({ path: "src/main.ts", size: 20, text: "export", truncated: true });
  await expect(readPreview(repo, "src")).rejects.toThrow("That isn't a file.");
  await expect(listDir(repo, "README.md")).rejects.toThrow("That isn't a folder.");
});

test("the IPC calls answer with errors rather than throwing, and only for known projects", async () => {
  const handlers = new Map<string, (...args: never[]) => unknown>();
  registerFiles({
    handle: (channel, fn) => void handlers.set(channel, fn as never),
    repoPath: (id) => (id === "p1" ? repo : null),
  });
  const list = handlers.get("files:list") as FilesApi["files:list"] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never;
  const read = handlers.get("files:read") as FilesApi["files:read"] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never;
  expect(await list("p2", "")).toEqual({ ok: false, error: "That project isn't in the app." });
  expect(await read("p1", "../secret.txt")).toEqual({ ok: false, error: "That path isn't in the project's repository." });
  expect(await read("p1", "escape.txt")).toEqual({ ok: false, error: "That path leads outside the project's repository." });
  expect(await read("p1", "gone.ts")).toEqual({ ok: false, error: "That file isn't there any more." });
  expect(await read("p1", "README.md")).toEqual({ ok: true, file: { path: "README.md", size: 8, text: "# Hello\n", truncated: false } });
  const listed = await list("p1", "src");
  expect(listed.ok && listed.entries.length).toBe(4);
});

test("line numbers and sizes", () => {
  expect(lineNumbers("")).toBe("1");
  expect(lineNumbers("a")).toBe("1");
  expect(lineNumbers("a\n")).toBe("1");
  expect(lineNumbers("a\nb")).toBe("1\n2");
  expect(lineNumbers("a\n\n")).toBe("1\n2");
  expect(formatSize(812)).toBe("812 B");
  expect(formatSize(4300)).toBe("4.2 KB");
  expect(formatSize(1_400_000)).toBe("1.3 MB");
  expect(formatSize(200 * 1024)).toBe("200 KB");
});
