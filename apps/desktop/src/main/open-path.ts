import { extname } from "node:path";

/**
 * Bundles and files that macOS runs, installs or follows when opened, rather than showing them.
 * Paths come from agents' tool calls, so these are shown in the Finder instead of opened.
 */
const LAUNCHABLE = new Set([
  // Apps, plug-ins and other bundles
  ".app", ".appex", ".bundle", ".plugin", ".framework", ".kext", ".prefpane", ".saver", ".qlgenerator", ".mdimporter", ".xpc",
  // Installers and disk images
  ".pkg", ".mpkg", ".dmg", ".iso",
  // Scripts and automations
  ".command", ".tool", ".terminal", ".sh", ".bash", ".zsh", ".csh", ".ksh", ".fish",
  ".py", ".pyw", ".jar",
  ".scpt", ".scptd", ".applescript", ".workflow", ".action", ".shortcut",
  // Links that open somewhere else
  ".webloc", ".inetloc", ".fileloc", ".url", ".desktop",
  // Configuration macOS applies when opened
  ".mobileconfig", ".configprofile",
]);

/** Whether opening `path` should show it in the Finder rather than open it. */
export function shouldReveal(path: string, info: { isDirectory: boolean; mode: number }): boolean {
  if (LAUNCHABLE.has(extname(path).toLowerCase())) return true;
  // A plain folder opens in the Finder; a file with an execute bit would run.
  return !info.isDirectory && (info.mode & 0o111) !== 0;
}
