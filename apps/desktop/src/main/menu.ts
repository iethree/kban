import { app, Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import type { MenuCommand } from "../ipc/contract";
import { checkForUpdates } from "./updater";

/** The macOS menu bar. Commands that belong to the UI are sent to the focused window. */
export function buildMenu(getWindow: () => BrowserWindow | null, openSettings: () => void) {
  const send = (command: MenuCommand) => () => getWindow()?.webContents.send("menu:command", command);
  const dev = !app.isPackaged;

  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: () => void checkForUpdates({ manual: true }) },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: openSettings },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [{ label: "Add Project…", accelerator: "CmdOrCtrl+O", click: send("add-project") }, { type: "separator" }, { role: "close" }],
    },
    // The standard Edit menu is what makes copy, paste and undo shortcuts work in text fields.
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+Shift+S", click: send("toggle-sidebar") },
        { type: "separator" },
        ...(dev ? ([{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }] as MenuItemConstructorOptions[]) : []),
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
