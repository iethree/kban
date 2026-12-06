import { beforeAll, describe, expect, test } from "bun:test";
import { MAX_MEDIA_BYTES, MEDIA_NAME_RE } from "@kban/shared/media";
import { byteRange, serveMedia, storeMedia, uploadName, type MediaBucket } from "../src/media";

// Workers' FixedLengthStream: a pass-through that fails unless exactly `length` bytes go through.
beforeAll(() => {
  (globalThis as Record<string, unknown>).FixedLengthStream ??= class {
    readable: ReadableStream;
    writable: WritableStream;
    constructor(length: number) {
      let seen = 0;
      const t = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, c) {
          seen += chunk.byteLength;
          if (seen > length) throw new Error("too long");
          c.enqueue(chunk);
        },
        flush() {
          if (seen !== length) throw new Error("too short");
        },
      });
      this.readable = t.readable;
      this.writable = t.writable;
    }
  };
});

type PutOptions = Parameters<MediaBucket["put"]>[2];
type Stored = { data: Uint8Array<ArrayBuffer>; http: PutOptions["httpMetadata"]; custom: Record<string, string> };

/** The part of an R2 bucket the media code uses, in memory. */
function memoryBucket() {
  const objects = new Map<string, Stored>();
  const meta = (key: string, o: Stored, range?: { offset: number; length: number }) => ({
    key,
    size: o.data.byteLength,
    httpEtag: `"${key}"`,
    range,
    writeHttpMetadata(h: Headers) {
      if (o.http.contentType) h.set("Content-Type", o.http.contentType);
      if (o.http.contentDisposition) h.set("Content-Disposition", o.http.contentDisposition);
      if (o.http.cacheControl) h.set("Cache-Control", o.http.cacheControl);
    },
  });
  const bucket = {
    async put(key: string, value: ReadableStream, options: PutOptions) {
      const data = new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { data, http: options.httpMetadata, custom: options.customMetadata });
      return {};
    },
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string, options?: { range?: Headers }) {
      const o = objects.get(key);
      if (!o) return null;
      const m = options?.range?.get("Range")?.match(/^bytes=(\d+)-(\d*)$/);
      if (!m) return { ...meta(key, o), body: new Response(o.data).body };
      const offset = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), o.data.byteLength - 1) : o.data.byteLength - 1;
      const range = { offset, length: end - offset + 1 };
      return { ...meta(key, o, range), body: new Response(o.data.slice(offset, end + 1)).body };
    },
  };
  return { bucket: bucket satisfies MediaBucket, objects };
}

const upload = (body: string, headers: Record<string, string>) =>
  new Request("https://kban.test/api/p/x/media", {
    method: "POST",
    body,
    headers: { "Content-Length": String(new TextEncoder().encode(body).byteLength), ...headers },
  });

describe("storeMedia", () => {
  test("stores the file under a random name and says where it's served", async () => {
    const { bucket, objects } = memoryBucket();
    const result = await storeMedia(
      upload("fake png", { "Content-Type": "image/png", "X-Kban-Filename": encodeURIComponent("my shot.png") }),
      bucket,
      "https://kban.test",
      "do-id",
    );
    if (!result.ok) throw new Error(result.error);
    const name = result.media.url.slice("https://kban.test/media/".length);
    expect(name).toMatch(MEDIA_NAME_RE);
    expect(name.endsWith(".png")).toBe(true);
    expect(result.media).toMatchObject({ name: "my shot.png", type: "image/png", size: 8 });
    const stored = objects.get(`media/${name}`)!;
    expect(new TextDecoder().decode(stored.data)).toBe("fake png");
    expect(stored.http.contentType).toBe("image/png");
    expect(stored.custom).toEqual({ project: "do-id", name: "my shot.png" });
  });

  test("refuses other types, files over the limit and bodies without a length", async () => {
    const { bucket, objects } = memoryBucket();
    const html = await storeMedia(upload("<script>", { "Content-Type": "text/html" }), bucket, "https://kban.test", "p");
    expect(html).toMatchObject({ ok: false, status: 415 });
    const big = new Request("https://kban.test/api/p/x/media", {
      method: "POST",
      body: "x",
      headers: { "Content-Type": "video/mp4", "Content-Length": String(MAX_MEDIA_BYTES + 1) },
    });
    expect(await storeMedia(big, bucket, "https://kban.test", "p")).toMatchObject({ ok: false, status: 413 });
    const noBody = new Request("https://kban.test/api/p/x/media", { method: "POST", headers: { "Content-Type": "image/png" } });
    expect(await storeMedia(noBody, bucket, "https://kban.test", "p")).toMatchObject({ ok: false, status: 411 });
    expect(objects.size).toBe(0);
  });

  test("a body longer than its Content-Length isn't stored", async () => {
    const { bucket, objects } = memoryBucket();
    const lying = new Request("https://kban.test/api/p/x/media", {
      method: "POST",
      body: "much more than four bytes",
      headers: { "Content-Type": "image/png", "Content-Length": "4" },
    });
    expect(await storeMedia(lying, bucket, "https://kban.test", "p")).toMatchObject({ ok: false });
    expect(objects.size).toBe(0);
  });
});

describe("serveMedia", () => {
  async function stored() {
    const { bucket } = memoryBucket();
    const result = await storeMedia(upload("0123456789", { "Content-Type": "video/mp4" }), bucket, "https://kban.test", "p");
    if (!result.ok) throw new Error(result.error);
    return { bucket, name: result.media.url.split("/").pop()! };
  }

  test("serves the file with its type, never to be run or sniffed", async () => {
    const { bucket, name } = await stored();
    const res = await serveMedia(new Request(`https://kban.test/media/${name}`), bucket, name);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
  });

  test("answers a Range request with just those bytes, so videos can seek", async () => {
    const { bucket, name } = await stored();
    const res = await serveMedia(new Request(`https://kban.test/media/${name}`, { headers: { Range: "bytes=2-5" } }), bucket, name);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(await res.text()).toBe("2345");
  });

  test("names that aren't stored files are not found, and only GET and HEAD work", async () => {
    const { bucket } = await stored();
    expect((await serveMedia(new Request("https://kban.test/media/../x"), bucket, "../x")).status).toBe(404);
    const missing = `${"0".repeat(32)}.png`;
    expect((await serveMedia(new Request(`https://kban.test/media/${missing}`), bucket, missing)).status).toBe(404);
    expect((await serveMedia(new Request("https://kban.test/media/a", { method: "DELETE" }), bucket, "a")).status).toBe(405);
  });
});

test("byteRange turns R2's range into inclusive bytes", () => {
  expect(byteRange(undefined, 10)).toBeNull();
  expect(byteRange({ offset: 2, length: 4 }, 10)).toEqual({ start: 2, end: 5 });
  expect(byteRange({ offset: 7 }, 10)).toEqual({ start: 7, end: 9 });
  expect(byteRange({ suffix: 3 }, 10)).toEqual({ start: 7, end: 9 });
});

test("uploadName keeps a readable file name and nothing else", () => {
  expect(uploadName(encodeURIComponent("Screen Shot 2026.png"))).toBe("Screen Shot 2026.png");
  expect(uploadName("..%2F..%2Fetc%2Fpasswd")).toBe("passwd");
  expect(uploadName("%E0%A4%A")).toBe("%E0%A4%A");
  expect(uploadName(null)).toBe("");
  expect(uploadName("a%0Ab.png")).toBe("ab.png");
});
