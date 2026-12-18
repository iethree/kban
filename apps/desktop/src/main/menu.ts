import { app, BrowserWindow, Menu } from "electron";
import type { MenuCommand, MenuState } from "../ipc/contract";
import { INITIAL_MENU_STATE, menuTemplate } from "./menu-template";
import { checkForUpdates } from "./updater";

/**
 * The macOS menu bar. Commands that belong to the UI are sent to the main window, which reports
 * what it shows (`update`) so the menu can check and enable its items.
 */
export function buildMenu(getWindow: () => BrowserWindow | null, openSettings: () => void) {
  let state: MenuState = INITIAL_MENU_STATE;
  const send = (command: MenuCommand) => {
    const main = getWindow();
    const focused = BrowserWindow.getFocusedWindow();
    // ⌘W in another window, e.g. Settings, closes that window.
    if (command === "close-pane" && focused && focused !== main) return focused.close();
    if (command === "command-palette" && focused !== main) main?.focus();
    main?.webContents.send("menu:command", command);
  };
  const render = () =>
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        menuTemplate(state, { send, openSettings, checkForUpdates: () => void checkForUpdates({ manual: true }) }, { appName: app.name, dev: !app.isPackaged }),
      ),
    );
  render();
  return {
    update(patch: Partial<MenuState>) {
      const next = { ...state, ...patch };
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      state = next;
      render();
    },
    /** The main window closed: nothing is on screen. */
    reset() {
      state = { ...INITIAL_MENU_STATE, projects: state.projects };
      render();
    },
  };
}
