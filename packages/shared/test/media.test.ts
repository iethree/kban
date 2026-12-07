import { expect, test } from "bun:test";
import { MAX_MEDIA_BYTES, MEDIA_NAME_RE, MEDIA_TYPES, mediaMarkdown, mediaProblem } from "../src/media";

test("only images and videos up to the size limit can be uploaded", () => {
  expect(mediaProblem({ type: "image/png", size: 10, name: "a.png" })).toBeNull();
  expect(mediaProblem({ type: "video/mp4", size: MAX_MEDIA_BYTES })).toBeNull();
  expect(mediaProblem({ type: "video/mp4", size: MAX_MEDIA_BYTES + 1, name: "big.mp4" })).toContain("100 MB");
  expect(mediaProblem({ type: "image/svg+xml", size: 10, name: "x.svg" })).toContain("isn't an image or video");
  expect(mediaProblem({ type: "text/html", size: 10 })).toContain("isn't an image or video");
  expect(mediaProblem({ type: "image/png", size: 0, name: "e.png" })).toContain("empty");
});

test("every allowed type's extension is one the server will serve", () => {
  for (const ext of Object.values(MEDIA_TYPES)) expect(`${"a".repeat(32)}.${ext}`).toMatch(MEDIA_NAME_RE);
  expect("../secret.png").not.toMatch(MEDIA_NAME_RE);
});

test("images are inserted as images and videos as links", () => {
  const url = "https://kban.dev/media/0123.png";
  expect(mediaMarkdown({ url, name: "Screen Shot [1].png", type: "image/png" })).toBe(`![Screen Shot \\[1\\].png](${url})`);
  expect(mediaMarkdown({ url, name: "demo.mp4", type: "video/mp4" })).toBe(`[demo.mp4](${url})`);
  expect(mediaMarkdown({ url, name: "  ", type: "image/png" })).toBe(`![file](${url})`);
});
