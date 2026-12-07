import { open, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FileEntry, FileImage, FilePreview, FilesApi, FilesResult } from "../ipc/files";

/** Files bigger than this are shown cut short. */
export const MAX_PREVIEW_BYTES = 1024 * 1024;
/** A folder lists at most this many entries. */
export const MAX_ENTRIES = 5000;
/** Images bigger than this aren't sent to the window. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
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

/**
 * The OS's temporary folders, where agents often leave screenshots and other output: the app's own
 * temp folder, /tmp, and on macOS /var/folders (where each user's temp folder lives). Each is
 * checked after following symlinks (see `resolveOpenable`), so /tmp is /private/tmp on macOS.
 */
export function tempRoots(platform: string = process.platform, tmp: string = tmpdir()): string[] {
  const roots = [tmp];
  if (platform !== "win32") roots.push("/tmp");
  if (platform === "darwin") roots.push("/private/tmp", "/var/folders", "/private/var/folders");
  return roots;
}

/**
 * The real path of `path` (absolute, or relative to `base`) if it's in one of `roots`, after
 * following symlinks in both, so a link can't lead somewhere else. Anything else is refused,
 * e.g. ~/.ssh. Roots that don't exist, and the filesystem's root, are skipped.
 */
export async function resolveOpenable(path: string, roots: readonly string[], base?: string | null): Promise<string> {
  const refused = new FilesError("Only files in the project, its worktrees or a temporary folder can be opened.");
  if (typeof path !== "string" || !path || path.includes("\0")) throw refused;
  if (!isAbsolute(path) && !(base && isAbsolute(base))) throw refused;
  const full = isAbsolute(path) ? resolve(path) : resolve(base!, path);
  const realRoots = (
    await Promise.all(roots.filter((r) => typeof r === "string" && isAbsolute(r)).map((r) => realpath(r).catch(() => null)))
  ).filter((r): r is string => !!r && r !== resolve(r, ".."));
  // Refuse before touching the path, so nothing about files elsewhere (even whether they exist) gets out.
  if (!realRoots.some((root) => inside(root, full)) && !roots.some((root) => isAbsolute(root) && inside(resolve(root), full))) throw refused;
  const real = await realpath(full).catch(() => {
    throw new FilesError("That file isn't there any more.");
  });
  if (!realRoots.some((root) => inside(root, real))) throw refused;
  return real;
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

/** The image type of a file's first bytes, or null if they aren't an image the window shows. */
export function sniffImage(bytes: Uint8Array, path: string): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (starts(0x42, 0x4d)) return "image/bmp";
  if (starts(0, 0, 1, 0)) return "image/x-icon";
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 && String.fromCharCode(...bytes.subarray(8, 12)).startsWith("avi")) return "image/avif";
  // An SVG is text, so it's taken by its name and checked for an <svg> tag. An <img> never runs its scripts.
  if (extname(path).toLowerCase() === ".svg" && new TextDecoder().decode(bytes.subarray(0, 4096)).includes("<svg")) return "image/svg+xml";
  return null;
}

/** Whether a path's name says it's an image. */
export const isImagePath = (path: string) => extname(path).toLowerCase() in IMAGE_TYPES;

/** An image file, as a data: URL the window can show. Refuses files that aren't images, and big ones. */
export async function readImage(full: string, max = MAX_IMAGE_BYTES): Promise<FileImage> {
  const info = await stat(full);
  if (!info.isFile()) throw new FilesError("That isn't a file.");
  if (info.size > max) throw new FilesError(`That image is too big to show (over ${Math.round(max / 1024 / 1024)} MB).`);
  const handle = await open(full, "r");
  try {
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const type = sniffImage(bytes, full);
    if (!type) throw new FilesError("That isn't an image.");
    return { path: full, size: bytesRead, type, url: `data:${type};base64,${bytes.toString("base64")}` };
  } finally {
    await handle.close();
  }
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

/**
 * Registers the code pane's calls: read-only access to files in each project's repository, and
 * images from the places `openRoots` allows (see `resolveOpenable`) for the chat.
 */
export function registerFiles({
  handle,
  repoPath,
  openRoots,
}: {
  handle: Handle;
  repoPath: (projectId: string) => string | null;
  /** Where files may be opened from for the project: see `resolveOpenable`. */
  openRoots: (projectId: string) => string[];
}) {
  const attempt = async <T extends object>(fn: () => Promise<T>): Promise<FilesResult<T>> => {
    try {
      return { ok: true, ...(await fn()) };
    } catch (err) {
      if (err instanceof FilesError) return { ok: false, error: err.message };
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { ok: false, error: "That file isn't there any more." };
      if (code === "EACCES" || code === "EPERM") return { ok: false, error: "The app isn't allowed to read that." };
      console.error(err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const run = async <T extends object>(projectId: string, fn: (root: string) => Promise<T>): Promise<FilesResult<T>> => {
    const root = repoPath(projectId);
    if (root === null) return { ok: false, error: "That project isn't in the app." };
    return attempt(() => fn(root));
  };
  handle("files:list", (projectId, dir) => run(projectId, (root) => listDir(root, dir)));
  handle("files:read", (projectId, path) => run(projectId, async (root) => ({ file: await readPreview(root, path) })));
  handle("files:image", (projectId, path, base) =>
    attempt(async () => ({ image: await readImage(await resolveOpenable(path, openRoots(projectId), base ?? repoPath(projectId))) })),
  );
}
