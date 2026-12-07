/**
 * Images and videos attached to cards and documents. Files are uploaded to a project
 * (`POST /api/p/<id>/media`, with the project's key when it has keys) and stored in R2 under a
 * random name. They are served from `/media/<name>` to anyone with that URL, like a GitHub
 * attachment: an <img> can't send a key, and the URL doesn't name the project, so passing an
 * image on doesn't give the board away.
 */

/** The largest file the server takes. */
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

/**
 * The types the server takes, and the extension each is stored with. SVG is left out: it can
 * carry scripts.
 */
export const MEDIA_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

/** A stored file's name: random, then the type's extension. */
export const MEDIA_NAME_RE = /^[0-9a-f]{32}\.(png|jpg|gif|webp|avif|mp4|webm|mov)$/;

/** Header carrying the file's original name (URI-encoded), used for its alt text and download name. */
export const MEDIA_NAME_HEADER = "X-Kban-Filename";

/** Headers for `POST /api/p/<id>/media`, whose body is the file itself. */
export function mediaUploadHeaders(file: { name: string; type: string }): Record<string, string> {
  return { "Content-Type": file.type, [MEDIA_NAME_HEADER]: encodeURIComponent(file.name) };
}

/** What the server answers to an upload. */
export interface UploadedMedia {
  /** Absolute URL of the stored file. */
  url: string;
  name: string;
  type: string;
  size: number;
}

/** Why a file can't be uploaded, or null if it can. */
export function mediaProblem(file: { type: string; size: number; name?: string }): string | null {
  const name = file.name ? `“${file.name}”` : "That file";
  if (!MEDIA_TYPES[file.type]) return `${name} isn't an image or video that can be attached (PNG, JPEG, GIF, WebP, AVIF, MP4, WebM or MOV).`;
  if (file.size > MAX_MEDIA_BYTES) return `${name} is over the ${MAX_MEDIA_BYTES / 1024 / 1024} MB limit.`;
  if (file.size === 0) return `${name} is empty.`;
  return null;
}

/**
 * The Markdown that shows an uploaded file: an image for pictures, a link for videos (Markdown
 * has no video syntax).
 */
export function mediaMarkdown(media: Pick<UploadedMedia, "url" | "name" | "type">): string {
  const label = media.name.replace(/[\\[\]]/g, "\\$&").replace(/\s+/g, " ").trim() || "file";
  return media.type.startsWith("image/") ? `![${label}](${media.url})` : `[${label}](${media.url})`;
}
