import { expect, test } from "bun:test";
import { readBodyWithin } from "../src/limited-body";
import { MAX_IMPORT_FILE_BYTES, importTooLargeError } from "../src/project-size";
import { LIMITS } from "@kban/shared/types";

/**
 * A chunked upload: no Content-Length, `chunks` pieces of `size` bytes. Records how many it handed
 * out and whether it was cancelled, so tests can see that reading stopped.
 */
function chunked(chunks: number, size: number) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled === chunks) return controller.close();
      state.pulled++;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const request = new Request("https://kban.test/import", { method: "POST", body, duplex: "half" } as RequestInit);
  expect(request.headers.get("Content-Length")).toBeNull();
  return { request, state };
}

test("reads a body within the limit as text, multi-byte characters included", async () => {
  const text = JSON.stringify({ title: "日本語 😀 café", columns: [] });
  const request = new Request("https://kban.test/import", { method: "POST", body: text });
  expect(await readBodyWithin(request, 1000)).toBe(text);
});

test("a body of exactly the limit is accepted", async () => {
  const { request } = chunked(4, 25);
  expect(await readBodyWithin(request, 100)).toBe("a".repeat(100));
});

test("an empty or missing body reads as empty text", async () => {
  expect(await readBodyWithin(new Request("https://kban.test/import", { method: "POST" }), 10)).toBe("");
  expect(await readBodyWithin(new Request("https://kban.test/import", { method: "POST", body: "" }), 10)).toBe("");
});

test("a chunked body with no Content-Length is refused once it passes the limit", async () => {
  const { request } = chunked(5, 25);
  expect(await readBodyWithin(request, 100)).toBeNull();
});

test("stops reading a body that never ends, instead of buffering it", async () => {
  const { request, state } = chunked(Number.POSITIVE_INFINITY, 1000);
  expect(await readBodyWithin(request, 10_000)).toBeNull();
  // Past the limit it reads at most about another limit's worth (to let the error reach the sender), then cancels.
  expect(state.pulled).toBeLessThanOrEqual(25);
  expect(state.cancelled).toBe(true);
});

test("a declared Content-Length over the limit is refused without reading it in", async () => {
  const request = new Request("https://kban.test/import", {
    method: "POST",
    body: "x".repeat(200),
    headers: { "Content-Length": "200" },
  });
  expect(await readBodyWithin(request, 100)).toBeNull();
});

test("a Content-Length that understates the body doesn't get it past the limit", async () => {
  const request = new Request("https://kban.test/import", {
    method: "POST",
    body: "x".repeat(200),
    headers: { "Content-Length": "10" },
  });
  expect(await readBodyWithin(request, 100)).toBeNull();
});

test("the import file limit comes from the project limit, with room for an export file's formatting", () => {
  expect(MAX_IMPORT_FILE_BYTES).toBeGreaterThan(LIMITS.projectBytes);
  expect(MAX_IMPORT_FILE_BYTES).toBeLessThanOrEqual(LIMITS.projectBytes * 2);
  expect(importTooLargeError()).toContain("10 MB");
  expect(importTooLargeError()).toContain("8 MB");
});
