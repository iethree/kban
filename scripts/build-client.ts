// Bundles the frontend and the kban CLI into ./dist for Workers static assets.
import { $ } from "bun";
import { CLI_VERSION, cliReleasePath } from "../packages/shared/src/cli-version";
import { UPDATE_PUBLIC_KEY } from "../apps/cli/src/update";
import { publicKeyFor, signRelease } from "../apps/cli/src/signature";

await $`rm -rf dist`;

const result = await Bun.build({
  entrypoints: ["./apps/web/src/index.html"],
  outdir: "./dist",
  minify: true,
  // The Markdown editor is loaded on demand, in its own chunk.
  splitting: true,
  publicPath: "/",
  env: "disable",
  // Fonts are copied in below rather than inlined into the CSS as data URIs.
  external: ["/fonts/*"],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The CLI is a single readable CommonJS file, so it runs on Node 18+ or Bun even when installed
// without a file extension. It's written to cliReleasePath (served as is, for installed CLIs to update
// from) with a signature beside it; the Worker also serves it at /kban.js (filling in its origin) and
// the /install script puts it on the user's PATH.
const cli = await Bun.build({
  entrypoints: ["./apps/cli/src/main.ts"],
  target: "node",
  format: "cjs",
  banner: "#!/usr/bin/env node",
});
if (!cli.success) {
  for (const log of cli.logs) console.error(log);
  process.exit(1);
}
const cliPath = `dist${cliReleasePath(CLI_VERSION)}`;
const cliBytes = new Uint8Array(await cli.outputs[0]!.arrayBuffer());
await Bun.write(cliPath, cliBytes);
console.log(`  ${cliPath}  ${(cliBytes.length / 1024).toFixed(1)} KB`);

// Installed CLIs only update to a build signed with the key whose public half is UPDATE_PUBLIC_KEY.
// The deploy workflow passes the private key in KBAN_CLI_SIGNING_KEY (PEM).
const signingKey = process.env.KBAN_CLI_SIGNING_KEY?.trim();
if (signingKey) {
  if (publicKeyFor(signingKey) !== UPDATE_PUBLIC_KEY) {
    console.error("KBAN_CLI_SIGNING_KEY isn't the key for UPDATE_PUBLIC_KEY in apps/cli/src/update.ts, so installed CLIs would refuse this build.");
    process.exit(1);
  }
  await Bun.write(`${cliPath}.sig`, `${signRelease(CLI_VERSION, cliBytes, signingKey)}\n`);
  console.log(`  ${cliPath}.sig`);
} else if (process.env.CI && UPDATE_PUBLIC_KEY) {
  // Deploying without a signature would leave every installed CLI unable to update.
  console.error("KBAN_CLI_SIGNING_KEY isn't set, so the CLI can't be signed. See the deploy notes in README.md.");
  process.exit(1);
} else {
  console.warn("  (the CLI isn't signed: KBAN_CLI_SIGNING_KEY isn't set, so installed CLIs won't update to this build)");
}

const fonts = "apps/web/node_modules/@fontsource-variable/inter/files";
await Bun.write("dist/fonts/inter-latin.woff2", Bun.file(`${fonts}/inter-latin-wght-normal.woff2`));
await Bun.write("dist/fonts/inter-latin-ext.woff2", Bun.file(`${fonts}/inter-latin-ext-wght-normal.woff2`));

for (const out of result.outputs) console.log(`  ${out.path.replace(process.cwd() + "/", "")}  ${(out.size / 1024).toFixed(1)} KB`);
