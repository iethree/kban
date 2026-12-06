/**
 * Reads a request body as UTF-8 text, giving up once it passes `limit` bytes. The bytes are counted
 * as they arrive, so a chunked upload (no Content-Length) can't get past the limit either, and
 * nothing past the limit is kept in memory. Returns null when the body is too large.
 *
 * A body that's too large is still read on (and thrown away) for up to another `limit` bytes, so
 * the sender of a file that's only somewhat too big gets the error rather than a dropped
 * connection; past that the stream is cancelled. Throws if the body can't be read.
 */
export async function readBodyWithin(request: Request, limit: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const declared = Number(request.headers.get("Content-Length"));
  if (declared > limit) {
    await discard(reader, limit);
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await discard(reader, limit);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Reads and drops up to `budget` more bytes, then cancels whatever is left. */
async function discard(reader: ReadableStreamDefaultReader<Uint8Array>, budget: number) {
  try {
    let dropped = 0;
    while (dropped <= budget) {
      const { done, value } = await reader.read();
      if (done) return;
      dropped += value.byteLength;
    }
    await reader.cancel();
  } catch {
    // The sender went away; there's nothing left to read.
  }
}
