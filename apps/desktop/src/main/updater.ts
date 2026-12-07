/**
 * Updates, as the user sees them: a quiet check soon after launch that speaks up only when there's a
 * newer release, an hourly check that only lights the update icon beside Settings, and "Check for
 * Updates…" in the kban menu (or a click on the icon), which always answers. Nothing is downloaded
 * until the user says so. See ./updates.ts for how a release is found and installed.
 */
import { app, BrowserWindow, dialog, shell } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableUpdate } from "../ipc/contract";
import { parseBuildInfo, type UpdateFeed } from "./build-info";
import { download, fetchLatest, fileUrl, forVersion, installAfterExit, installTarget, isNewer, zipFor, type Release } from "./updates";

const HOUR = 60 * 60 * 1000;

let feed: UpdateFeed | null = null;
let available: AvailableUpdate | null = null;
let busy = false;
let onChange: (update: AvailableUpdate | null) => void = () => {};

/** The newer release the last check found, if any. */
export function availableUpdate(): AvailableUpdate | null {
  return available;
}

/**
 * Starts checking, in a packaged build with an update feed (scripts/package.ts records one when
 * KBAN_UPDATE_GITHUB or KBAN_UPDATE_URL is set). `changed` hears when a newer release is found.
 */
export function startUpdateChecks(changed: (update: AvailableUpdate | null) => void): void {
  try {
    if (!app.isPackaged) return;
    feed = parseBuildInfo(readFileSync(join(app.getAppPath(), "package.json"), "utf8")).updates;
    if (!feed) return;
    onChange = changed;
    // Once the window is up, look for a newer release, and say nothing if there isn't one.
    setTimeout(() => void checkForUpdates({ manual: false }), 5_000);
    setInterval(() => void refresh().catch((err) => console.error("Update check failed:", err)), HOUR);
  } catch (err) {
    console.error("Update checks unavailable:", err);
  }
}

/** Looks for a newer release and records what it finds, without asking anything. */
async function refresh(): Promise<Release | null> {
  if (!feed) return null;
  const release = await fetchLatest(feed);
  const newer = isNewer(release.version, app.getVersion()) && !!zipFor(release, process.arch);
  const next = newer ? { version: release.version } : null;
  if (next?.version !== available?.version) {
    available = next;
    onChange(available);
  }
  return release;
}

function parent(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
}

async function message(options: Electron.MessageBoxOptions) {
  const win = parent();
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

/** `manual`: the user asked, so say so when there's nothing new, or it failed. */
export async function checkForUpdates({ manual }: { manual: boolean }): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await check(manual);
  } catch (err) {
    if (manual) {
      await message({ type: "error", message: "Couldn't update kban", detail: err instanceof Error ? err.message : String(err) });
    } else {
      console.error("Update check failed:", err);
    }
  } finally {
    busy = false;
    parent()?.setProgressBar(-1);
  }
}

async function check(manual: boolean) {
  const current = app.getVersion();
  if (!feed) {
    if (manual) await message({ type: "info", message: "This copy of kban doesn't check for updates", detail: `It's version ${current}, built without a place to look for new ones.` });
    return;
  }
  const release = await refresh();
  if (!release || !available) {
    if (manual) await message({ type: "info", message: "kban is up to date", detail: `You have version ${current}.` });
    return;
  }

  const { response } = await message({
    type: "info",
    message: `kban ${release.version} is available`,
    detail: `You have version ${current}. Update now? kban will restart, and agents that are working carry on after it.`,
    buttons: ["Update and Restart", "Later", "Release Notes"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 2) void shell.openExternal(forVersion(feed.page, release.version));
  if (response !== 0) return;

  const target = await installTarget(process.execPath);
  if ("problem" in target) throw new Error(target.problem);

  // The Dock icon shows the download's progress.
  const file = zipFor(release, process.arch)!;
  const update = await download(fileUrl(feed, release.version, file), file, (fraction) => parent()?.setProgressBar(fraction));

  installAfterExit(process.pid, target.bundle, update);
  app.quit();
}
