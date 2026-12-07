import { expect, test } from "bun:test";
import { isWebLink, openWebLink } from "./links";

test("http and https links are web links", () => {
  expect(isWebLink("http://localhost:3000/path")).toBe(true);
  expect(isWebLink("https://example.com/a?b=c#d")).toBe(true);
  expect(isWebLink("HTTPS://EXAMPLE.COM")).toBe(true);
});

test("other schemes and junk are not", () => {
  for (const uri of ["file:///etc/passwd", "javascript:alert(1)", "vscode://file/x", "kban://x", "mailto:a@b.c", "data:text/html,hi", "example.com", ""]) {
    expect(isWebLink(uri)).toBe(false);
  }
});

test("openWebLink opens only web links", () => {
  const opened: string[] = [];
  const open = (url: string) => opened.push(url);
  expect(openWebLink("https://example.com", open)).toBe(true);
  expect(openWebLink("javascript:alert(1)", open)).toBe(false);
  expect(openWebLink("file:///tmp/x", open)).toBe(false);
  expect(openWebLink("HTTP://Example.com/Path", open)).toBe(true);
  expect(opened).toEqual(["https://example.com/", "http://example.com/Path"]);
});
