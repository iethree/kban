/**
 * The code pane's part of the IPC contract (see contract.ts): the main process lists and reads files
 * in a project's repository, read-only, and the renderer shows them. It also reads images for the
 * chat, which may be in a worktree or a temporary folder too. Paths are relative to the
 * repository's root, with "/" between parts; "" is the root itself.
 */

export interface FileEntry {
  name: string;
  /** From the repository's root, e.g. "src/main.ts". */
  path: string;
  kind: "dir" | "file";
}

export interface FilePreview {
  path: string;
  /** The file's size in bytes. */
  size: number;
  /** The file's text, or its first part when `truncated`; null for binary files. */
  text: string | null;
  truncated: boolean;
}

/** An image file, read by the main process for the chat or the code pane to show. */
export interface FileImage {
  /** Its real path, after following symlinks. */
  path: string;
  /** Its size in bytes. */
  size: number;
  /** Its MIME type, from its first bytes, e.g. "image/png". */
  type: string;
  /** A data: URL of the image. */
  url: string;
}

export type FilesResult<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface FilesApi {
  /** A folder's files and folders, folders first. `more`: there were too many to list them all. */
  "files:list": (projectId: string, dir: string) => FilesResult<{ entries: FileEntry[]; more: boolean }>;
  /** A file's contents, to show. Large files are cut short and binary ones aren't sent. */
  "files:read": (projectId: string, path: string) => FilesResult<{ file: FilePreview }>;
  /**
   * An image to show, e.g. a screenshot an agent took. `path` is absolute, or relative to `base`
   * (by default the repository). Only images in the project, its worktrees or the OS's temporary
   * folders are sent, and not big ones.
   */
  "files:image": (projectId: string, path: string, base?: string) => FilesResult<{ image: FileImage }>;
}

export const FILES_CHANNELS = ["files:list", "files:read", "files:image"] as const satisfies readonly (keyof FilesApi)[];
