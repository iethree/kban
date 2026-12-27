// Preloaded before every test file (bunfig.toml), whichever files a `bun test` run includes.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * @tiptap/react decides once, when it is first loaded, whether it is on a server: if there's no
 * `window` then, every editor it makes afterwards is null (useEditor's SSR path). Bun runs all test
 * files in one process and shares loaded modules between them, so the first file to load it decides
 * for the rest. Test files add a DOM (happy-dom) only while they run, and Markdown.tsx loads the
 * editor lazily, so the load can finish after a file has removed its DOM: then a later file's
 * editor tests all fail, depending on which files ran before it. Load it here, with a DOM, so no
 * test file can load it without one.
 */
GlobalRegistrator.register();
await import("@tiptap/react");
await GlobalRegistrator.unregister();
