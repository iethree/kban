// Packages the desktop app for macOS: release/kban-<version>-arm64.dmg and .zip. Run from apps/desktop.
//
// Signing and notarizing happen when the environment has them (electron-builder reads these):
//   CSC_LINK / CSC_KEY_PASSWORD, or CSC_NAME for a "Developer ID Application" identity in the Keychain
//   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER   (notarization)
// Without them the build is signed ad hoc: fine on this Mac, but Gatekeeper blocks it elsewhere. Either
// way its signature verifies, which the app checks before installing an update (src/main/updates.ts).
//
// Where the app looks for updates. Without either, the app never checks.
//   KBAN_UPDATE_GITHUB=<owner>/<repo>   the repository's latest GitHub release (what CI uses)
//   KBAN_UPDATE_URL                     an https folder holding latest-mac.yml, the zip and the dmg
// KBAN_VERSION: the version to build (CI sets it from scripts/next-version.ts). Defaults to package.json's.
import { $ } from "bun";
import { build, Platform } from "electron-builder";
import { folderFeed, githubFeed } from "../src/main/build-info";
import { appIconPng } from "../src/main/icon";
import { TAG_PREFIX } from "./next-version";

const pkg = await Bun.file("package.json").json();
const version: string = process.env.KBAN_VERSION || pkg.version;
const updateGithub = process.env.KBAN_UPDATE_GITHUB;
const updateUrl = updateGithub ? undefined : process.env.KBAN_UPDATE_URL;
const signed = !!(process.env.CSC_LINK || process.env.CSC_NAME);
// electron-builder skips all signing in a pull request's CI build (it sees GITHUB_BASE_REF), which would
// leave the bundle with a signature that doesn't verify. Its guard is there to keep signing secrets
// away from pull requests; an ad hoc signature uses none, so let it sign.
if (!signed) process.env.CSC_FOR_PULL_REQUEST = "true";
if (updateGithub && !/^[\w.-]+\/[\w.-]+$/.test(updateGithub)) throw new Error(`KBAN_UPDATE_GITHUB "${updateGithub}" isn't <owner>/<repo>`);
const installed = async (name: string) => (await Bun.file(`node_modules/${name}/package.json`).json()).version as string;

await $`bun scripts/build.ts`;

// The bundles include everything except what stays external (see scripts/build.ts). Stage those
// in a plain npm-style folder, so electron-builder doesn't have to understand the workspace.
const STAGE = "release/app";
await $`rm -rf release`;
await $`mkdir -p ${STAGE}`;
await $`cp -R dist ${STAGE}/dist`;
const runtimeDeps = ["@anthropic-ai/claude-agent-sdk", "zod", "node-pty"];
await Bun.write(
  `${STAGE}/package.json`,
  JSON.stringify(
    {
      name: "kban",
      productName: "kban",
      version,
      description: "Kanban boards with local agents",
      main: "dist/main.cjs",
      // Where src/main/updater.ts looks for new releases; without it, the app never checks.
      kban: {
        updates: updateGithub ? githubFeed(updateGithub, TAG_PREFIX) : updateUrl ? folderFeed(updateUrl) : null,
      },
      dependencies: Object.fromEntries(await Promise.all(runtimeDeps.map(async (d) => [d, await installed(d)]))),
    },
    null,
    2,
  ),
);
await $`bun install --linker hoisted --production`.cwd(STAGE);
// node-pty's package ships its spawn-helper without the execute bit, and shells can't start without it.
await $`chmod +x ${STAGE}/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper`;
// The app icon: the favicon on Apple's icon grid (src/main/icon.ts), made into an .icns with macOS's
// iconutil (electron-builder's own conversion of a PNG stalls).
const ICONSET = `${STAGE}/build/icon.iconset`;
for (const size of [16, 32, 128, 256, 512]) {
  await Bun.write(`${ICONSET}/icon_${size}x${size}.png`, appIconPng(size));
  await Bun.write(`${ICONSET}/icon_${size}x${size}@2x.png`, appIconPng(size * 2));
}
await $`iconutil -c icns ${ICONSET} -o ${STAGE}/build/icon.icns`;
await $`rm -rf ${ICONSET}`;

// electron-builder writes latest-mac.yml (the zip's name and hash, which the app reads) only for a build
// with somewhere to publish. It never publishes itself: CI uploads the release.
const [owner, repo] = updateGithub?.split("/") ?? [];
const publish = updateGithub
  ? [{ provider: "github" as const, owner, repo, releaseType: "release" as const }]
  : updateUrl
    ? [{ provider: "generic" as const, url: updateUrl }]
    : undefined;

await build({
  targets: Platform.MAC.createTarget(["dmg", "zip"], 3 /* arm64 */),
  projectDir: STAGE,
  config: {
    appId: "dev.kban.desktop",
    productName: "kban",
    electronVersion: await installed("electron"),
    directories: { output: "../dist-mac" },
    // Agents run the Claude Code CLI installed on the Mac, so the SDK's own copy isn't shipped.
    // node-pty ships binaries for other platforms, and its sources, which an arm64 Mac build doesn't need.
    files: [
      "dist/**",
      "node_modules/**",
      "package.json",
      "!node_modules/@anthropic-ai/claude-agent-sdk-*/**",
      "!node_modules/node-pty/prebuilds/!(darwin-arm64)/**",
      "!node_modules/node-pty/{deps,src,third_party,scripts}/**",
    ],
    // The terminal's native module and its spawn-helper have to be real files to load and run.
    asarUnpack: ["node_modules/node-pty/**"],
    // node-pty's prebuilt module uses Node-API, so it loads in Electron as it is.
    npmRebuild: false,
    mac: {
      icon: "build/icon.icns",
      category: "public.app-category.developer-tools",
      // The hardened runtime is what notarization needs; an ad hoc signature can't load node-pty under it.
      hardenedRuntime: signed,
      // Ad hoc unless the environment provides an identity (see above).
      identity: signed ? undefined : "-",
      notarize: signed && !!process.env.APPLE_API_KEY,
    },
    dmg: { title: "kban ${version}" },
    // Electron's build-time switches (https://github.com/electron/fuses), set before signing: the app
    // can't be started as plain Node or with a debugger or NODE_OPTIONS, and loads only its own
    // app.asar, checked against the hash in the signed Info.plist.
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      enableCookieEncryption: true,
      grantFileProtocolExtraPrivileges: false,
    },
    ...(publish ? { publish } : {}),
  },
  publish: "never",
});

const feed = updateGithub ? `GitHub releases of ${updateGithub}` : updateUrl;
console.log(`\nBuilt kban ${version} in release/dist-mac (${signed ? "signed" : "signed ad hoc"}${feed ? `, updates from ${feed}` : ", no update feed"}).`);
