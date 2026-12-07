import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { fixHappyDom } from "../../../packages/board-ui/test/happy-dom-purify";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let hl: typeof import("../src/renderer/code/highlight");
let CodePanel: typeof import("../src/renderer/code/CodePanel").CodePanel;

/** The files the fake main process has, by path. */
const files: Record<string, string> = {};

beforeAll(async () => {
  GlobalRegistrator.register();
  // Without this DOMPurify misreads happy-dom's nodes, and these tests would prove nothing.
  fixHappyDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === "files:list") {
        const entries = Object.keys(files).map((path) => ({ name: path, path, kind: "file" }));
        return { ok: true, entries, more: false };
      }
      if (channel === "files:read") {
        const path = args[1] as string;
        const text = files[path]!;
        return { ok: true, file: { path, size: text.length, text, truncated: false } };
      }
      throw new Error(`unexpected ${channel}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  hl = await import("../src/renderer/code/highlight");
  ({ CodePanel } = await import("../src/renderer/code/CodePanel"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  for (const path of Object.keys(files)) delete files[path];
});

test("a file's language comes from its extension or name, then its #! line, else it's plain text", () => {
  const { languageFor } = hl;
  expect(languageFor("src/App.tsx")).toBe("typescript");
  expect(languageFor("lib/x.MJS")).toBe("javascript");
  expect(languageFor("src/metabase/core.clj")).toBe("clojure");
  expect(languageFor("index.html")).toBe("xml");
  expect(languageFor("wrangler.jsonc")).toBe("json");
  expect(languageFor("docs/README.md")).toBe("markdown");
  expect(languageFor("Cargo.toml")).toBe("ini");
  expect(languageFor("deploy/Dockerfile")).toBe("dockerfile");
  expect(languageFor("Dockerfile.dev")).toBe("dockerfile");
  expect(languageFor("Makefile")).toBe("makefile");
  expect(languageFor("Gemfile")).toBe("ruby");
  expect(languageFor(".env.local")).toBe("bash");
  expect(languageFor("bin/kban", "#!/usr/bin/env bun\nconsole.log(1)")).toBe("javascript");
  expect(languageFor("scripts/run", "#!/bin/zsh\necho hi")).toBe("bash");
  expect(languageFor("tool", "#!/usr/bin/env python3\n")).toBe("python");
  expect(languageFor("notes.txt")).toBeNull();
  expect(languageFor("LICENSE", "MIT License")).toBeNull();
  expect(languageFor("Gemfile.lock")).toBeNull();
  expect(languageFor("photo.png")).toBeNull();
});

test("languages load on first use; an unknown one never does", async () => {
  const { highlight, isLoaded, loadLanguage, languageLabel } = hl;
  expect(isLoaded("go")).toBe(false);
  expect(highlight("package main", "go")).toBeNull();
  expect(await loadLanguage("go")).toBe(true);
  expect(isLoaded("go")).toBe(true);
  expect(languageLabel("go")).toBe("Go");
  expect(highlight("package main", "go")).toContain('<span class="hljs-keyword">package</span>');
  expect(await loadLanguage("cobol")).toBe(false);
  expect(highlight("IDENTIFICATION DIVISION.", "cobol")).toBeNull();
});

test("HTML embeds CSS and JavaScript, and loading it with them doesn't wait on itself", async () => {
  const { highlight, loadLanguage } = hl;
  expect(await loadLanguage("xml")).toBe(true);
  const html = highlight("<style>a { color: red }</style><script>let x = 1</script>", "xml")!;
  expect(html).toContain('<span class="hljs-attribute">color</span>');
  expect(html).toContain('<span class="hljs-keyword">let</span>');
});

test("markup in a file stays text: highlighted output is only classed spans around escaped text", async () => {
  const { highlight, loadLanguage } = hl;
  await loadLanguage("typescript");
  await loadLanguage("markdown");
  const source = [
    `const s = "<script>alert(1)</script>";`,
    "// <img src=x onerror=alert(1)>",
    "const t = `</span><b style=\"x\">bold</b>`;",
  ].join("\n");
  for (const language of ["typescript", "xml", "markdown"]) {
    const html = highlight(source, language)!;
    const box = document.createElement("div");
    box.innerHTML = html;
    expect(box.querySelectorAll("script, img, b").length).toBe(0);
    for (const element of box.querySelectorAll("*")) {
      expect(element.tagName).toBe("SPAN");
      expect([...element.attributes].map((a) => a.name)).toEqual(["class"]);
    }
    // Every character of the file is still there, as text.
    expect(box.textContent).toBe(source);
  }
});

test("files too long to highlight quickly show as plain text", async () => {
  const { highlight, loadLanguage, MAX_HIGHLIGHT_CHARS } = hl;
  await loadLanguage("json");
  expect(highlight("[1]", "json")).not.toBeNull();
  expect(highlight("[" + "1,".repeat(MAX_HIGHLIGHT_CHARS / 2) + "1]", "json")).toBeNull();
});

async function openFile(path: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const project = { id: "p1", repoPath: "/repo" } as Parameters<typeof CodePanel>[0]["project"];
  await act(async () => root.render(<CodePanel project={project} onClose={() => {}} />));
  await act(async () => await new Promise((r) => setTimeout(r, 0)));
  const item = [...host.querySelectorAll<HTMLButtonElement>(".code-tree-item")].find((b) => b.title === path)!;
  await act(async () => item.click());
  // Let the file and its language load.
  for (let i = 0; i < 3; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
  return host;
}

test("the Code pane highlights a file and names its language; a <script> in it stays inert text", async () => {
  files["src/page.ts"] = 'export const html = "<script>window.pwned = true</script>";\n';
  const host = await openFile("src/page.ts");
  const code = host.querySelector(".code-text code")!;
  expect(code.className).toBe("hljs language-typescript");
  expect(code.querySelector(".hljs-keyword")?.textContent).toBe("export");
  expect(code.querySelectorAll("script").length).toBe(0);
  expect(code.textContent).toBe(files["src/page.ts"]!);
  expect((window as unknown as { pwned?: boolean }).pwned).toBeUndefined();
  expect(host.querySelector(".code-view-language")?.textContent).toBe("TypeScript");
});

test("the Code pane shows a file in no language it knows as plain text", async () => {
  files["notes.txt"] = "<b>not bold</b>\n";
  const host = await openFile("notes.txt");
  const code = host.querySelector(".code-text code")!;
  expect(code.className).toBe("");
  expect(code.children.length).toBe(0);
  expect(code.textContent).toBe("<b>not bold</b>\n");
});
