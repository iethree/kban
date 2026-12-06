// Packages the desktop app for macOS: release/kban-<version>-arm64.dmg and .zip. Run from apps/desktop.
//
// Signing and notarizing happen when the environment has them (electron-builder reads these):
//   CSC_LINK / CSC_KEY_PASSWORD, or a "Developer ID Application" identity in the Keychain
//   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER   (notarization)
// Without them the build is unsigned: fine on this Mac, but Gatekeeper blocks it elsewhere.
//
// KBAN_UPDATE_URL: where the app looks for updates (a folder holding latest-mac.yml and the zip).
// Without it the app never checks.
import { $ } from "bun";
import { build, Platform } from "electron-builder";
import { appIconPng } from "../src/main/icon";

const pkg = await Bun.file("package.json").json();
const installed = async (name: string) => (await Bun.file(`node_modules/${name}/package.json`).json()).version as string;

await $`bun scripts/build.ts`;

// The bundles include everything except what stays external (see scripts/build.ts). Stage those
// in a plain npm-style folder, so electron-builder doesn't have to understand the workspace.
const STAGE = "release/app";
await $`rm -rf release`;
await $`mkdir -p ${STAGE}`;
await $`cp -R dist ${STAGE}/dist`;
const runtimeDeps = ["@anthropic-ai/claude-agent-sdk", "zod", "electron-updater"];
await Bun.write(
  `${STAGE}/package.json`,
  JSON.stringify(
    {
      name: "kban",
      productName: "kban",
      version: pkg.version,
      description: "Kanban boards with local agents",
      main: "dist/main.cjs",
      dependencies: Object.fromEntries(await Promise.all(runtimeDeps.map(async (d) => [d, await installed(d)]))),
    },
    null,
    2,
  ),
);
await $`bun install --linker hoisted --production`.cwd(STAGE);
// The app icon: the favicon on Apple's icon grid (src/main/icon.ts). electron-builder makes the .icns.
await Bun.write(`${STAGE}/build/icon.png`, appIconPng());

const updateUrl = process.env.KBAN_UPDATE_URL;
const signed = !!(process.env.CSC_LINK || process.env.CSC_NAME);

await build({
  targets: Platform.MAC.createTarget(["dmg", "zip"], 3 /* arm64 */),
  projectDir: STAGE,
  config: {
    appId: "dev.kban.desktop",
    productName: "kban",
    electronVersion: await installed("electron"),
    directories: { output: "../dist-mac" },
    files: ["dist/**", "node_modules/**", "package.json"],
    // Claude Code is a native binary the SDK starts from its own folder, so it can't live in the asar.
    asarUnpack: ["node_modules/@anthropic-ai/**"],
    mac: {
      icon: "build/icon.png",
      category: "public.app-category.developer-tools",
      hardenedRuntime: true,
      // Unsigned unless the environment provides an identity (see above).
      identity: signed ? undefined : null,
      notarize: signed && !!process.env.APPLE_API_KEY,
    },
    dmg: { title: "kban ${version}" },
    ...(updateUrl ? { publish: [{ provider: "generic" as const, url: updateUrl }] } : {}),
  },
  publish: "never",
});

console.log(`\nBuilt release/dist-mac (${signed ? "signed" : "unsigned"}${updateUrl ? `, updates from ${updateUrl}` : ", no update feed"}).`);
