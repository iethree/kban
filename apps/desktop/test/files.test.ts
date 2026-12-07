import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilesApi } from "../src/ipc/files";
import { listDir, MAX_IMAGE_BYTES, readImage, readPreview, registerFiles, resolveInRepo, resolveOpenable, sniffImage, tempRoots } from "../src/main/files";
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
    openRoots: () => [repo],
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

// Where files may be opened from: the project, its worktrees and temporary folders, and nothing else.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const fakeTmp = join(tmp, "fake-tmp");
const fakeTmpLink = join(tmp, "fake-tmp-link");
const elsewhereWorktree = join(tmp, "worktrees", "113-x");
const home = join(tmp, "home");
mkdirSync(fakeTmp, { recursive: true });
mkdirSync(elsewhereWorktree, { recursive: true });
mkdirSync(join(home, ".ssh"), { recursive: true });
symlinkSync(fakeTmp, fakeTmpLink);
writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE KEY");
writeFileSync(join(fakeTmp, "shot.png"), PNG);
writeFileSync(join(fakeTmp, "notes.txt"), "just text");
writeFileSync(join(fakeTmp, "drawing.svg"), '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');
writeFileSync(join(fakeTmp, "fake.svg"), "not really");
writeFileSync(join(elsewhereWorktree, "out.png"), PNG);
symlinkSync(join(home, ".ssh", "id_ed25519"), join(fakeTmp, "key.png"));
symlinkSync(join(home, ".ssh"), join(fakeTmp, "ssh"));
const roots = [repo, elsewhereWorktree, fakeTmpLink];

test("files in the project, its worktrees and temporary folders can be opened, through symlinked roots too", async () => {
  expect(await resolveOpenable(join(repo, "README.md"), roots)).toBe(join(repo, "README.md"));
  expect(await resolveOpenable("README.md", roots, repo)).toBe(join(repo, "README.md"));
  expect(await resolveOpenable(join(repo, ".git", "kban-worktrees", "1"), roots)).toBe(join(repo, ".git", "kban-worktrees", "1"));
  expect(await resolveOpenable(join(elsewhereWorktree, "out.png"), roots)).toBe(join(elsewhereWorktree, "out.png"));
  // The root is a symlink, as /tmp is on macOS: the file is found either way, at its real path.
  expect(await resolveOpenable(join(fakeTmpLink, "shot.png"), roots)).toBe(join(fakeTmp, "shot.png"));
  expect(await resolveOpenable(join(fakeTmp, "shot.png"), roots)).toBe(join(fakeTmp, "shot.png"));
  expect(await resolveOpenable("shot.png", roots, fakeTmpLink)).toBe(join(fakeTmp, "shot.png"));
});

test("files anywhere else are refused, including through symlinks and '..'", async () => {
  const refused = "Only files in the project, its worktrees or a temporary folder can be opened.";
  for (const path of [
    join(home, ".ssh", "id_ed25519"),
    join(fakeTmp, "key.png"),
    join(fakeTmp, "ssh", "id_ed25519"),
    join(fakeTmpLink, "..", "home", ".ssh", "id_ed25519"),
    join(repo, "escape.txt"),
    join(repo, "escape-dir", "secret.txt"),
    outside,
    "/etc/hosts",
    "",
    "a\0b",
  ]) {
    await expect(resolveOpenable(path, roots, repo)).rejects.toThrow(refused);
  }
  // Relative paths need an absolute base, and can't climb out of it.
  await expect(resolveOpenable("README.md", roots)).rejects.toThrow(refused);
  await expect(resolveOpenable("README.md", roots, "repo")).rejects.toThrow(refused);
  await expect(resolveOpenable("../secret.txt", roots, repo)).rejects.toThrow(refused);
  // A missing file in an allowed place says so; one elsewhere doesn't say whether it exists.
  await expect(resolveOpenable(join(fakeTmp, "gone.png"), roots)).rejects.toThrow("That file isn't there any more.");
  await expect(resolveOpenable(join(home, "gone.png"), roots)).rejects.toThrow(refused);
});

test("roots that are missing, relative or the filesystem's root allow nothing", async () => {
  const refused = "Only files in the project, its worktrees or a temporary folder can be opened.";
  await expect(resolveOpenable("/etc/hosts", ["/"])).rejects.toThrow(refused);
  await expect(resolveOpenable(join(repo, "README.md"), ["", "repo", join(tmp, "missing")])).rejects.toThrow(refused);
  await expect(resolveOpenable(join(repo, "README.md"), [])).rejects.toThrow(refused);
});

test("the temporary folders are the OS's own, plus /tmp, and /var/folders on macOS", () => {
  expect(tempRoots("darwin", "/var/folders/ab/xyz/T")).toEqual(["/var/folders/ab/xyz/T", "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]);
  expect(tempRoots("linux", "/tmp")).toEqual(["/tmp", "/tmp"]);
  expect(tempRoots("win32", "C:\\Temp")).toEqual(["C:\\Temp"]);
  expect(tempRoots()).toContain(tmpdir());
});

test("images are read as data URLs, by their first bytes; other files and big images are refused", async () => {
  const image = await readImage(join(fakeTmp, "shot.png"));
  expect(image).toEqual({ path: join(fakeTmp, "shot.png"), size: PNG.length, type: "image/png", url: `data:image/png;base64,${PNG.toString("base64")}` });
  expect((await readImage(join(fakeTmp, "drawing.svg"))).type).toBe("image/svg+xml");
  await expect(readImage(join(fakeTmp, "fake.svg"))).rejects.toThrow("That isn't an image.");
  await expect(readImage(join(fakeTmp, "notes.txt"))).rejects.toThrow("That isn't an image.");
  await expect(readImage(join(repo, "logo.png"))).rejects.toThrow("That isn't an image.");
  await expect(readImage(fakeTmp)).rejects.toThrow("That isn't a file.");
  await expect(readImage(join(fakeTmp, "shot.png"), 8)).rejects.toThrow("That image is too big to show");
  expect(MAX_IMAGE_BYTES).toBeGreaterThanOrEqual(10 * 1024 * 1024);
  expect(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "a.bin")).toBe("image/jpeg");
  expect(sniffImage(new TextEncoder().encode("GIF89a"), "a")).toBe("image/gif");
  expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "), "a")).toBe("image/webp");
  expect(sniffImage(new TextEncoder().encode("<svg></svg>"), "a.txt")).toBeNull();
});

test("the image call reads only from the places it's given, relative to the repository by default", async () => {
  const handlers = new Map<string, (...args: never[]) => unknown>();
  registerFiles({
    handle: (channel, fn) => void handlers.set(channel, fn as never),
    repoPath: (id) => (id === "p1" ? repo : null),
    openRoots: (id) => (id === "p1" ? roots : [fakeTmp]),
  });
  const image = handlers.get("files:image") as FilesApi["files:image"] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never;
  const ok = await image("p1", join(fakeTmpLink, "shot.png"));
  expect(ok.ok && ok.image.type).toBe("image/png");
  expect((await image("p1", "README.md")).ok).toBe(false);
  expect(await image("p1", "key.png", fakeTmp)).toEqual({ ok: false, error: "Only files in the project, its worktrees or a temporary folder can be opened." });
  expect(await image("p1", join(home, ".ssh", "id_ed25519"))).toEqual({ ok: false, error: "Only files in the project, its worktrees or a temporary folder can be opened." });
  // A project the app doesn't know (the Director's) still sees temporary folders, by absolute path.
  const director = await image("director", join(fakeTmp, "shot.png"));
  expect(director.ok).toBe(true);
  expect((await image("director", join(elsewhereWorktree, "out.png"))).ok).toBe(false);
});
