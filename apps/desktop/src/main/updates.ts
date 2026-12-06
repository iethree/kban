import { app, dialog } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";

const HOUR = 60 * 60 * 1000;

/**
 * Checks for updates in a packaged build that was given an update feed (scripts/package.ts writes
 * app-update.yml when KBAN_UPDATE_URL is set). Downloads in the background and offers a restart.
 * macOS only installs updates to signed apps, so unsigned builds skip this too.
 */
export async function startUpdateChecks(): Promise<void> {
  if (!app.isPackaged || !existsSync(join(process.resourcesPath, "app-update.yml"))) return;
  const { autoUpdater } = await import("electron-updater");
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("error", (err) => console.error("Update check failed:", err));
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
  const check = () => void autoUpdater.checkForUpdates().catch((err) => console.error("Update check failed:", err));
  check();
  setInterval(check, 6 * HOUR);
}
