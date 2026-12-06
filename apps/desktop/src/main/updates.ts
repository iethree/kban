import { app, dialog, shell } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { downloadLink, parseBuildInfo } from "./build-info";

const HOUR = 60 * 60 * 1000;

/**
 * Checks for updates in a packaged build that was given an update feed (scripts/package.ts writes
 * app-update.yml when KBAN_UPDATE_GITHUB or KBAN_UPDATE_URL is set), every six hours.
 *
 * A signed build downloads in the background and offers a restart. macOS installs updates only into
 * signed apps, so an unsigned build instead offers, once per version, to open the new version's
 * download page. Nothing here throws: a failed check is logged and tried again later.
 */
export async function startUpdateChecks(): Promise<void> {
  try {
    if (!app.isPackaged || !existsSync(join(process.resourcesPath, "app-update.yml"))) return;
    const build = parseBuildInfo(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
    const { autoUpdater } = await import("electron-updater");
    autoUpdater.autoDownload = build.signed;
    autoUpdater.autoInstallOnAppQuit = build.signed;
    autoUpdater.on("error", (err) => console.error("Update check failed:", err));

    if (build.signed) {
      autoUpdater.on("update-downloaded", async (info) => {
        const { response } = await dialog.showMessageBox({
          type: "info",
          buttons: ["Restart Now", "Later"],
          defaultId: 0,
          cancelId: 1,
          message: `kban ${info.version} is ready.`,
          detail: "Restart to use it. Agents that are working carry on after the restart.",
        });
        if (response === 0) autoUpdater.quitAndInstall();
      });
    } else {
      const offered = new Set<string>();
      autoUpdater.on("update-available", async (info) => {
        const link = downloadLink(build, info.version);
        if (!link || offered.has(info.version)) return;
        offered.add(info.version);
        try {
          const { response } = await dialog.showMessageBox({
            type: "info",
            buttons: ["Download", "Later"],
            defaultId: 0,
            cancelId: 1,
            message: `kban ${info.version} is available.`,
            detail: `You have ${app.getVersion()}. This copy of kban isn't signed, so it can't update itself: download the new version and move it to Applications in place of this one.`,
          });
          if (response === 0) await shell.openExternal(link);
        } catch (err) {
          console.error("Update offer failed:", err);
        }
      });
    }

    const check = () => void autoUpdater.checkForUpdates().catch((err) => console.error("Update check failed:", err));
    check();
    setInterval(check, 6 * HOUR);
  } catch (err) {
    console.error("Update checks unavailable:", err);
  }
}
