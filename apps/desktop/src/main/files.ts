import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FileEntry, FilePreview, FilesApi, FilesResult } from "../ipc/files";

/** Files bigger than this are shown cut short. */
export const MAX_PREVIEW_BYTES = 1024 * 1024;
/** A folder lists at most this many entries. */
export const MAX_ENTRIES = 5000;
/** A NUL byte in this much of the start of a file makes it binary. */
const SNIFF_BYTES = 8000;
/** Never listed or read: git's own files (which hold the app's worktrees too) and Finder's clutter. */
const HIDDEN = new Set([".git", ".DS_Store"]);

export class FilesError extends Error {}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The absolute path of `rel` in the repository at `root`, after following symlinks. Refuses paths
 * that leave the repository, by "..", an absolute path or a symlink, and anything in `.git`.
 */
export async function resolveInRepo(root: string, rel: string): Promise<string> {
  if (typeof rel !== "string" || rel.includes("\0") || isAbsolute(rel)) throw new FilesError("That path isn't in the project's repository.");
  const parts = rel.split(/[\\/]/).filter((p) => p && p !== ".");
  if (parts.some((p) => HIDDEN.has(p))) throw new FilesError("That path isn't shown.");
  const realRoot = await realpath(root).catch(() => {
    throw new FilesError("The project's repository isn't there.");
  });
  const full = resolve(realRoot, ...parts);
  if (!inside(realRoot, full)) throw new FilesError("That path isn't in the project's repository.");
  const real = await realpath(full).catch(() => {
    throw new FilesError("That file isn't there any more.");
  });
  if (!inside(realRoot, real)) throw new FilesError("That path leads outside the project's repository.");
  if (relative(realRoot, real).split(sep).some((p) => HIDDEN.has(p))) throw new FilesError("That path isn't shown.");
  return real;
}

const joinRel = (dir: string, name: string) => (dir.split(/[\\/]/).filter((p) => p && p !== ".").concat(name)).join("/");

/** The folder's entries, folders first and then by name. Symlinks show as what they point to; broken ones are left out. */
export async function listDir(root: string, dir: string): Promise<{ entries: FileEntry[]; more: boolean }> {
  const full = await resolveInRepo(root, dir);
  if (!(await stat(full)).isDirectory()) throw new FilesError("That isn't a folder.");
  const dirents = (await readdir(full, { withFileTypes: true })).filter((d) => !HIDDEN.has(d.name));
  const more = dirents.length > MAX_ENTRIES;
  const entries: FileEntry[] = [];
  for (const d of dirents.slice(0, MAX_ENTRIES)) {
    let kind: FileEntry["kind"] | null = d.isDirectory() ? "dir" : d.isFile() ? "file" : null;
    if (d.isSymbolicLink()) {
      const target = await stat(join(full, d.name)).catch(() => null);
      kind = target?.isDirectory() ? "dir" : target?.isFile() ? "file" : null;
    }
    if (kind) entries.push({ name: d.name, path: joinRel(dir, d.name), kind });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) : a.kind === "dir" ? -1 : 1));
  return { entries, more };
}

/** The file's text, up to `max` bytes, or no text if it looks binary. */
export async function readPreview(root: string, path: string, max = MAX_PREVIEW_BYTES): Promise<FilePreview> {
  const full = await resolveInRepo(root, path);
  const info = await stat(full);
  if (!info.isFile()) throw new FilesError("That isn't a file.");
  const handle = await open(full, "r");
  try {
    const buffer = Buffer.alloc(Math.min(info.size, max));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const rel = path.split(/[\\/]/).filter((p) => p && p !== ".").join("/");
    if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return { path: rel, size: info.size, text: null, truncated: false };
    return { path: rel, size: info.size, text: new TextDecoder("utf-8").decode(bytes), truncated: bytesRead < info.size };
  } finally {
    await handle.close();
  }
}

type Handle = <C extends keyof FilesApi>(channel: C, fn: (...args: Parameters<FilesApi[C]>) => Promise<ReturnType<FilesApi[C]>>) => void;

/** Registers the code pane's calls: read-only access to files in each project's repository. */
export function registerFiles({ handle, repoPath }: { handle: Handle; repoPath: (projectId: string) => string | null }) {
  const run = async <T extends object>(projectId: string, fn: (root: string) => Promise<T>): Promise<FilesResult<T>> => {
    const root = repoPath(projectId);
    if (root === null) return { ok: false, error: "That project isn't in the app." };
    try {
      return { ok: true, ...(await fn(root)) };
    } catch (err) {
      if (err instanceof FilesError) return { ok: false, error: err.message };
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { ok: false, error: "That file isn't there any more." };
      if (code === "EACCES" || code === "EPERM") return { ok: false, error: "The app isn't allowed to read that." };
      console.error(err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  handle("files:list", (projectId, dir) => run(projectId, (root) => listDir(root, dir)));
  handle("files:read", (projectId, path) => run(projectId, async (root) => ({ file: await readPreview(root, path) })));
}
