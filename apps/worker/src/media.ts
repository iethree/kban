// Images and videos attached to cards (see packages/shared/src/media.ts). Uploads reach the
// project's Durable Object first, which checks the key, then come here to be stored.
import { MAX_MEDIA_BYTES, MEDIA_NAME_HEADER, MEDIA_NAME_RE, MEDIA_TYPES, mediaProblem, type UploadedMedia } from "@kban/shared/media";

/** R2's description of a stored file, as far as it's used here. */
interface StoredFile {
  size: number;
  httpEtag: string;
  range?: ByteRangeSpec;
  writeHttpMetadata(headers: Headers): void;
}
type ByteRangeSpec = { offset?: number; length?: number; suffix?: number };

/** The part of an R2 bucket media uses (written out, so tests can run without the Workers types). */
export interface MediaBucket {
  put(
    key: string,
    value: ReadableStream,
    options: { httpMetadata: { contentType: string; cacheControl: string; contentDisposition?: string }; customMetadata: Record<string, string> },
  ): Promise<unknown>;
  head(key: string): Promise<StoredFile | null>;
  get(key: string, options: { range: Headers; onlyIf: Headers }): Promise<StoredFile | (StoredFile & { body: ReadableStream }) | null>;
}

/** Workers' FixedLengthStream: passes bytes through, and fails unless exactly `length` of them do. */
const fixedLengthStream = (length: number) =>
  new (globalThis as unknown as { FixedLengthStream: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream(length);

const objectKey = (name: string) => `media/${name}`;

/** A random 128-bit name with the type's extension. */
function randomName(type: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}.${MEDIA_TYPES[type]}`;
}

/** The file's original name from the upload's header, cut down to something safe to show. */
export function uploadName(header: string | null): string {
  let name = "";
  try {
    name = decodeURIComponent(header ?? "");
  } catch {
    name = header ?? "";
  }
  // Only the last path part, without control characters.
  name = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name.slice(0, 200);
}

export type StoreResult = { ok: true; media: UploadedMedia } | { ok: false; status: number; error: string };

/**
 * Stores the request's body (the file itself, not a form) in the bucket. The body is
 * checked against its Content-Length as it streams, so a file can't turn out bigger than it said.
 * `project` is the project's Durable Object id, kept with the file so it can be traced back.
 */
export async function storeMedia(request: Request, bucket: MediaBucket, origin: string, project: string): Promise<StoreResult> {
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  const lengthHeader = request.headers.get("Content-Length");
  const size = Number(lengthHeader);
  const name = uploadName(request.headers.get(MEDIA_NAME_HEADER));
  if (!request.body || !lengthHeader || !Number.isInteger(size)) {
    return { ok: false, status: 411, error: "Send the file as the request body, with its Content-Length." };
  }
  const problem = mediaProblem({ type, size, name });
  if (problem) return { ok: false, status: size > MAX_MEDIA_BYTES ? 413 : MEDIA_TYPES[type] ? 400 : 415, error: problem };

  const stored = randomName(type);
  const { readable, writable } = fixedLengthStream(size);
  const piping = request.body.pipeTo(writable).catch(() => {});
  try {
    await bucket.put(objectKey(stored), readable, {
      httpMetadata: {
        contentType: type,
        cacheControl: "public, max-age=31536000, immutable",
        ...(name ? { contentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(name)}` } : {}),
      },
      customMetadata: { project, ...(name ? { name } : {}) },
    });
  } catch (err) {
    console.error("Media upload failed:", err);
    return { ok: false, status: 400, error: "The upload was cut short or didn't match its Content-Length." };
  } finally {
    await piping;
  }
  return { ok: true, media: { url: `${origin}/media/${stored}`, name: name || stored, type, size } };
}

/** Serves `/media/<name>` to anyone with the URL, with ranges so videos can seek. */
export async function serveMedia(request: Request, bucket: MediaBucket, name: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Use GET\n", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!MEDIA_NAME_RE.test(name)) return notFound();
  const key = objectKey(name);
  const object =
    request.method === "HEAD" ? await bucket.head(key) : await bucket.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) return notFound();

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  // Served from the app's own origin, so never let the browser run or reinterpret it.
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");

  if (!("body" in object)) {
    // A HEAD, or a conditional GET whose condition failed.
    if (request.method === "HEAD") {
      headers.set("Content-Length", String(object.size));
      return new Response(null, { headers });
    }
    const status = request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since") ? 304 : 412;
    return new Response(null, { status, headers });
  }

  const { body } = object as StoredFile & { body: ReadableStream };
  const range = request.headers.has("Range") ? byteRange(object.range, object.size) : null;
  if (range) {
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${object.size}`);
    headers.set("Content-Length", String(range.end - range.start + 1));
    return new Response(body, { status: 206, headers });
  }
  headers.set("Content-Length", String(object.size));
  return new Response(body, { headers });
}

/** The inclusive byte range R2 returned for a Range request, or null if it didn't return one. */
export function byteRange(range: ByteRangeSpec | undefined, size: number): { start: number; end: number } | null {
  if (!range) return null;
  let start: number;
  let length: number;
  if ("suffix" in range && range.suffix !== undefined) {
    length = Math.min(range.suffix, size);
    start = size - length;
  } else {
    start = "offset" in range && range.offset !== undefined ? range.offset : 0;
    length = "length" in range && range.length !== undefined ? range.length : size - start;
  }
  return { start, end: Math.min(size, start + length) - 1 };
}

const notFound = () => new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
