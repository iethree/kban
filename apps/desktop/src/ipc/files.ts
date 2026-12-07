/**
 * The code pane's part of the IPC contract (see contract.ts): the main process lists and reads files
 * in a project's repository, read-only, and the renderer shows them. Paths are relative to the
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

export type FilesResult<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface FilesApi {
  /** A folder's files and folders, folders first. `more`: there were too many to list them all. */
  "files:list": (projectId: string, dir: string) => FilesResult<{ entries: FileEntry[]; more: boolean }>;
  /** A file's contents, to show. Large files are cut short and binary ones aren't sent. */
  "files:read": (projectId: string, path: string) => FilesResult<{ file: FilePreview }>;
}

export const FILES_CHANNELS = ["files:list", "files:read"] as const satisfies readonly (keyof FilesApi)[];
