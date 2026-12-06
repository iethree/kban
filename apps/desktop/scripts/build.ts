// Builds the desktop app into ./dist: the main process and preload script for Electron's Node,
// and the renderer page with its assets. Run from apps/desktop.
import { $ } from "bun";

await $`rm -rf dist`;

async function build(options: Parameters<typeof Bun.build>[0], label: string) {
  const result = await Bun.build(options);
  if (!result.success) {
    console.error(`${label} failed:`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  for (const out of result.outputs) console.log(`  ${out.path.replace(process.cwd() + "/", "")}  ${(out.size / 1024).toFixed(1)} KB`);
  return result;
}

// Electron loads the main process and (sandboxed) preload scripts as CommonJS.
for (const [entry, name] of [
  ["src/main/index.ts", "main.cjs"],
  ["src/preload/index.ts", "preload.cjs"],
] as const) {
  // The Agent SDK stays in node_modules: it finds Claude Code's binary relative to its own files.
  // So does node-pty: it loads its native module and spawn-helper from its own folder.
  const result = await build(
    { entrypoints: [entry], target: "node", format: "cjs", external: ["electron", "@anthropic-ai/claude-agent-sdk", "zod", "electron-updater", "node-pty"] },
    name,
  );
  await Bun.write(`dist/${name}`, result.outputs[0]!);
}

await build(
  {
    entrypoints: ["src/renderer/index.html"],
    outdir: "dist/renderer",
    minify: true,
    splitting: true,
    publicPath: "/",
    env: "disable",
    external: ["/fonts/*"],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  },
  "renderer",
);

const fonts = "../web/node_modules/@fontsource-variable/inter/files";
await Bun.write("dist/renderer/fonts/inter-latin.woff2", Bun.file(`${fonts}/inter-latin-wght-normal.woff2`));
await Bun.write("dist/renderer/fonts/inter-latin-ext.woff2", Bun.file(`${fonts}/inter-latin-ext-wght-normal.woff2`));
