import { extname, join, normalize, sep } from "node:path";

/** The custom scheme the renderer is served from, so it has a real origin and the History API works. */
export const APP_SCHEME = "app";
export const APP_ORIGIN = `${APP_SCHEME}://kban`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

/**
 * The file in `root` that answers an app:// request. Paths without a file extension are app routes
 * and get index.html. Returns null for anything that would leave `root`.
 */
export function resolveAsset(root: string, url: string): { path: string; type: string } | null {
  const { host, pathname } = new URL(url);
  if (host !== "kban") return null;
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path.includes("\0")) return null;
  const file = extname(path) ? normalize(join(root, path)) : join(root, "index.html");
  if (file !== root && !file.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
  return { path: file, type: TYPES[extname(file)] ?? "application/octet-stream" };
}
