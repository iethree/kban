import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Editor as EditorType } from "@tiptap/core";
import type { UploadedMedia } from "@kban/shared/media";

// The editor needs a DOM. Register one for this file only, and import the editor after it.
let Editor: typeof EditorType;
let lib: typeof import("../src/lib/markdown-editor");
let drop: typeof import("../src/lib/media-drop");
beforeAll(async () => {
  GlobalRegistrator.register();
  ({ Editor } = await import("@tiptap/core"));
  lib = await import("../src/lib/markdown-editor");
  drop = await import("../src/lib/media-drop");
});
afterAll(() => GlobalRegistrator.unregister());

/** An editor whose uploads wait until the test settles them. */
function setup(md: string) {
  const errors: string[] = [];
  const pending: { file: File; resolve: (m: UploadedMedia) => void; reject: (e: Error) => void }[] = [];
  const upload = (file: File) => new Promise<UploadedMedia>((resolve, reject) => pending.push({ file, resolve, reject }));
  const media = { uploader: () => upload, onError: (m: string) => errors.push(m) };
  const editor = new Editor({ extensions: lib.markdownExtensions({ media }), content: md, contentType: "markdown" });
  return { editor, media, errors, pending };
}

const file = (name: string, type: string, size = 4) => new File(["x".repeat(size)], name, { type });
const settle = () => new Promise((r) => setTimeout(r, 0));

test("a dropped image is uploaded, then shown where it was dropped", async () => {
  const { editor, media, pending } = setup("Before after");
  // Inside the paragraph, after "Before ".
  expect(drop.uploadFiles(editor, [file("shot.png", "image/png")], 8, media)).toBe(true);
  expect(pending).toHaveLength(1);
  expect(drop.pendingUploads(editor)).toBe(1);
  // The note isn't part of the text, so nothing would be saved yet.
  expect(lib.editorMarkdown(editor)).toBe("Before after");

  pending[0]!.resolve({ url: "https://kban.test/media/abc.png", name: "shot.png", type: "image/png", size: 4 });
  await settle();
  expect(drop.pendingUploads(editor)).toBe(0);
  const md = lib.editorMarkdown(editor);
  expect(md).toContain("![shot.png](https://kban.test/media/abc.png)");
  expect(md).toContain("Before");
  expect(md).toContain("after");
});

test("a video becomes a link", async () => {
  const { editor, media, pending } = setup("");
  drop.uploadFiles(editor, [file("demo.mp4", "video/mp4")], 1, media);
  pending[0]!.resolve({ url: "https://kban.test/media/abc.mp4", name: "demo.mp4", type: "video/mp4", size: 4 });
  await settle();
  expect(lib.editorMarkdown(editor)).toBe("[demo.mp4](https://kban.test/media/abc.mp4)");
});

test("files that can't be attached say why, and a failed upload leaves the text as it was", async () => {
  const { editor, media, pending, errors } = setup("Text");
  drop.uploadFiles(editor, [file("notes.pdf", "application/pdf"), file("ok.png", "image/png")], 1, media);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("notes.pdf");
  expect(pending.map((p) => p.file.name)).toEqual(["ok.png"]);

  pending[0]!.reject(new Error("Without a key this project is read-only."));
  await settle();
  expect(errors[1]).toContain("read-only");
  expect(drop.pendingUploads(editor)).toBe(0);
  expect(lib.editorMarkdown(editor)).toBe("Text");
});

test("nothing is uploaded where files can't be attached", () => {
  const { editor, media, pending } = setup("Text");
  expect(drop.uploadFiles(editor, [file("a.png", "image/png")], 1, { ...media, uploader: () => null })).toBe(false);
  editor.setEditable(false);
  expect(drop.uploadFiles(editor, [file("a.png", "image/png")], 1, media)).toBe(false);
  expect(pending).toHaveLength(0);
});

test("an upload that finishes after the field closed is dropped quietly", async () => {
  const { editor, media, pending } = setup("Text");
  drop.uploadFiles(editor, [file("a.png", "image/png")], 1, media);
  editor.destroy();
  pending[0]!.resolve({ url: "https://kban.test/media/abc.png", name: "a.png", type: "image/png", size: 4 });
  await settle();
});
