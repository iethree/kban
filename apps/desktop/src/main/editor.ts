import { isAbsolute } from "node:path";

/**
 * The vscode:// link that opens an absolute path in VS Code, a folder as a window. A URL rather than
 * the `code` command, which an app opened from the Finder usually can't find on its PATH.
 */
export function vscodeUrl(path: string): string {
  if (!isAbsolute(path)) throw new Error(`Not an absolute path: ${path}`);
  const segments = path.split(/[\\/]+/).filter(Boolean).map(encodeURIComponent);
  return `vscode://file/${segments.join("/")}`;
}
