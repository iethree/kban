import { isAbsolute, resolve, sep } from "node:path";

/**
 * `path` resolved against `root`, or null if it ends up outside `root`. Card worktrees live under
 * the repository's .git folder, so they count as inside it.
 */
export function pathInside(root: string, path = "."): string | null {
  const full = resolve(root, path);
  return full === root || full.startsWith(root.endsWith(sep) ? root : root + sep) ? full : null;
}

/**
 * The vscode:// link that opens an absolute path in VS Code, a folder as a window. A URL rather than
 * the `code` command, which an app opened from the Finder usually can't find on its PATH.
 */
export function vscodeUrl(path: string): string {
  if (!isAbsolute(path)) throw new Error(`Not an absolute path: ${path}`);
  const segments = path.split(/[\\/]+/).filter(Boolean).map(encodeURIComponent);
  return `vscode://file/${segments.join("/")}`;
}
