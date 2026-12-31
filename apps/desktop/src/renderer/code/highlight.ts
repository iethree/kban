// Syntax highlighting for the Code pane. highlight.js runs without eval and marks tokens with
// classes only (<span class="hljs-keyword">), so it works under the renderer's CSP; desktop.css
// colours the classes for light and dark. Each language is a separate chunk, loaded the first
// time a file needs it.
import hljs from "highlight.js/lib/core";
import type { LanguageFn } from "highlight.js";
import DOMPurify, { type DOMPurify as Purifier } from "dompurify";

type Loader = () => Promise<{ default: LanguageFn }>;

/** The languages the pane knows, by highlight.js name, and any it embeds (HTML's CSS and JS). */
const LANGUAGES: Record<string, { load: Loader; embeds?: string[] }> = {
  bash: { load: () => import("highlight.js/lib/languages/bash") },
  c: { load: () => import("highlight.js/lib/languages/c") },
  clojure: { load: () => import("highlight.js/lib/languages/clojure") },
  cpp: { load: () => import("highlight.js/lib/languages/cpp") },
  csharp: { load: () => import("highlight.js/lib/languages/csharp") },
  css: { load: () => import("highlight.js/lib/languages/css") },
  dart: { load: () => import("highlight.js/lib/languages/dart") },
  diff: { load: () => import("highlight.js/lib/languages/diff") },
  dockerfile: { load: () => import("highlight.js/lib/languages/dockerfile"), embeds: ["bash"] },
  elixir: { load: () => import("highlight.js/lib/languages/elixir") },
  go: { load: () => import("highlight.js/lib/languages/go") },
  graphql: { load: () => import("highlight.js/lib/languages/graphql") },
  haskell: { load: () => import("highlight.js/lib/languages/haskell") },
  ini: { load: () => import("highlight.js/lib/languages/ini") },
  java: { load: () => import("highlight.js/lib/languages/java") },
  javascript: { load: () => import("highlight.js/lib/languages/javascript"), embeds: ["xml", "css", "graphql"] },
  json: { load: () => import("highlight.js/lib/languages/json") },
  kotlin: { load: () => import("highlight.js/lib/languages/kotlin") },
  less: { load: () => import("highlight.js/lib/languages/less") },
  lua: { load: () => import("highlight.js/lib/languages/lua") },
  makefile: { load: () => import("highlight.js/lib/languages/makefile") },
  markdown: { load: () => import("highlight.js/lib/languages/markdown") },
  nginx: { load: () => import("highlight.js/lib/languages/nginx") },
  objectivec: { load: () => import("highlight.js/lib/languages/objectivec") },
  perl: { load: () => import("highlight.js/lib/languages/perl") },
  php: { load: () => import("highlight.js/lib/languages/php") },
  powershell: { load: () => import("highlight.js/lib/languages/powershell") },
  properties: { load: () => import("highlight.js/lib/languages/properties") },
  protobuf: { load: () => import("highlight.js/lib/languages/protobuf") },
  python: { load: () => import("highlight.js/lib/languages/python") },
  r: { load: () => import("highlight.js/lib/languages/r") },
  ruby: { load: () => import("highlight.js/lib/languages/ruby") },
  rust: { load: () => import("highlight.js/lib/languages/rust") },
  scala: { load: () => import("highlight.js/lib/languages/scala") },
  scss: { load: () => import("highlight.js/lib/languages/scss") },
  sql: { load: () => import("highlight.js/lib/languages/sql") },
  swift: { load: () => import("highlight.js/lib/languages/swift") },
  typescript: { load: () => import("highlight.js/lib/languages/typescript"), embeds: ["xml", "css", "graphql"] },
  xml: { load: () => import("highlight.js/lib/languages/xml"), embeds: ["css", "javascript"] },
  yaml: { load: () => import("highlight.js/lib/languages/yaml") },
};

/** File extensions (lower case, without the dot) and the language they hold. */
const EXTENSIONS: Record<string, string> = {
  sh: "bash", bash: "bash", zsh: "bash", ksh: "bash", fish: "bash", env: "bash",
  c: "c", h: "c",
  clj: "clojure", cljs: "clojure", cljc: "clojure", edn: "clojure", bb: "clojure",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", ino: "cpp",
  cs: "csharp",
  css: "css",
  dart: "dart",
  diff: "diff", patch: "diff",
  dockerfile: "dockerfile",
  ex: "elixir", exs: "elixir",
  go: "go",
  graphql: "graphql", gql: "graphql",
  hs: "haskell",
  ini: "ini", toml: "ini", cfg: "ini", conf: "ini", editorconfig: "ini", gitconfig: "ini",
  java: "java",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json", map: "json",
  kt: "kotlin", kts: "kotlin",
  less: "less",
  lua: "lua",
  mk: "makefile", mak: "makefile",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  m: "objectivec", mm: "objectivec",
  pl: "perl", pm: "perl",
  php: "php",
  ps1: "powershell", psm1: "powershell",
  properties: "properties",
  proto: "protobuf",
  py: "python", pyi: "python", pyw: "python",
  r: "r",
  rb: "ruby", rake: "ruby", gemspec: "ruby",
  rs: "rust",
  scala: "scala", sc: "scala", sbt: "scala",
  scss: "scss", sass: "scss",
  sql: "sql",
  swift: "swift",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  html: "xml", htm: "xml", xhtml: "xml", xml: "xml", svg: "xml", plist: "xml", xsd: "xml", xsl: "xml", vue: "xml", svelte: "xml",
  yml: "yaml", yaml: "yaml",
};

/** Whole file names that say what they hold where an extension doesn't. */
const NAMES: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  makefile: "makefile", gnumakefile: "makefile",
  gemfile: "ruby", rakefile: "ruby", podfile: "ruby", brewfile: "ruby", vagrantfile: "ruby",
  ".bashrc": "bash", ".bash_profile": "bash", ".zshrc": "bash", ".zprofile": "bash", ".profile": "bash", ".env": "bash",
  ".gitconfig": "ini", ".editorconfig": "ini", ".npmrc": "ini",
  "nginx.conf": "nginx",
};

/** Interpreters named on a script's first line ("#!/usr/bin/env node"). */
const INTERPRETERS: [RegExp, string][] = [
  [/\b(?:ba|z|k|da)?sh\b/, "bash"],
  [/\b(?:node|bun|deno)\b/, "javascript"],
  [/\bpython[\d.]*\b/, "python"],
  [/\bruby\b/, "ruby"],
  [/\bperl\b/, "perl"],
  [/\bphp\b/, "php"],
  [/\b(?:bb|clojure)\b/, "clojure"],
];

/**
 * The language of the file at `path`, from its name or extension, or else from the interpreter
 * on its first line; null when it's none the pane knows, so the file shows as plain text.
 */
export function languageFor(path: string, text = ""): string | null {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (NAMES[name]) return NAMES[name];
  // "Dockerfile.dev", "Makefile.local".
  const variant = /^(dockerfile|containerfile|makefile)\./.exec(name)?.[1];
  if (variant) return NAMES[variant]!;
  const dot = name.lastIndexOf(".");
  if (dot !== -1) {
    const extension = EXTENSIONS[name.slice(dot + 1)];
    if (extension) return extension;
    // ".env.local", ".env.example".
    if (name.startsWith(".env.")) return "bash";
  }
  if (text.startsWith("#!")) {
    const line = text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"));
    for (const [pattern, language] of INTERPRETERS) if (pattern.test(line)) return language;
  }
  return null;
}

/** Markdown fences can name a language directly or use an extension such as tsx. */
export function fenceLanguage(tag: string): string | null {
  const name = tag.toLowerCase();
  if (name === "shell") return "bash";
  if (Object.hasOwn(LANGUAGES, name)) return name;
  return Object.hasOwn(EXTENSIONS, name) ? EXTENSIONS[name]! : null;
}

const registering = new Map<string, Promise<boolean>>();
const ready = new Set<string>();

/** Loads one language's definition and registers it; true once it's registered. */
function register(language: string): Promise<boolean> {
  const known = LANGUAGES[language];
  if (!known) return Promise.resolve(false);
  let done = registering.get(language);
  if (!done) {
    done = known.load().then(
      ({ default: definition }) => {
        if (!hljs.getLanguage(language)) hljs.registerLanguage(language, definition);
        return true;
      },
      () => {
        registering.delete(language);
        return false;
      },
    );
    registering.set(language, done);
  }
  return done;
}

/** Whether `language`, and the languages it embeds, are ready to highlight with. */
export function isLoaded(language: string): boolean {
  return ready.has(language);
}

/** Loads `language` and the languages it embeds; true once it's ready, false if it can't be. */
export async function loadLanguage(language: string): Promise<boolean> {
  if (!(await register(language))) return false;
  // Embedded languages are optional: without one, that part shows as plain text.
  await Promise.all((LANGUAGES[language]?.embeds ?? []).map(register));
  ready.add(language);
  return true;
}

/** The language's name for people, "TypeScript", once it's loaded. */
export function languageLabel(language: string): string | null {
  return hljs.getLanguage(language)?.name ?? null;
}

/** Past this, highlighting would hold up the pane for too long, so a file shows as plain text. */
export const MAX_HIGHLIGHT_CHARS = 256 * 1024;

let purifier: Purifier | null = null;

/**
 * `text` as highlighted HTML, or null when `language` isn't loaded or the text is too long.
 * highlight.js escapes the text itself; the result is sanitised as well, down to spans with
 * classes, so nothing in a file can ever become markup or script.
 */
export function highlight(text: string, language: string): string | null {
  if (text.length > MAX_HIGHLIGHT_CHARS || !isLoaded(language)) return null;
  const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
  purifier ??= DOMPurify(window);
  return purifier.sanitize(html, { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"] });
}
