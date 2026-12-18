import type { MenuItemConstructorOptions } from "electron";
import type { MenuCommand, MenuState, ProjectSection, WorkspacePanes } from "../ipc/contract";

export const INITIAL_MENU_STATE: MenuState = {
  project: false,
  projects: 0,
  section: null,
  panes: null,
  sidebarCollapsed: false,
  canReopenPane: false,
};

export interface MenuActions {
  /** Sends a command to the main window. */
  send: (command: MenuCommand) => void;
  openSettings: () => void;
  checkForUpdates: () => void;
}

const SECTIONS: { section: ProjectSection; label: string }[] = [
  { section: "board", label: "Board" },
  { section: "list", label: "List" },
  { section: "docs", label: "Documents" },
  { section: "activity", label: "Activity" },
  { section: "stats", label: "Stats" },
];

const PANES: { pane: keyof WorkspacePanes; label: string }[] = [
  { pane: "board", label: "Board Pane" },
  { pane: "chat", label: "Agents Pane" },
  { pane: "terminal", label: "Terminal Pane" },
  { pane: "code", label: "Code Pane" },
  { pane: "github", label: "Pull Requests Pane" },
  { pane: "commands", label: "Commands Pane" },
];

/**
 * The macOS menu bar for what the window shows. Shortcuts follow the Mac's conventions and stay off
 * plain Control keys, which belong to the terminal, and off ⌥⌘1–6, which set headings in the editor:
 * ⌘1–5 pick a section, ⌃⌘1–6 show or hide a pane, ⌃⌘S the sidebar (as in the Finder).
 */
export function menuTemplate(state: MenuState, actions: MenuActions, options: { appName: string; dev: boolean }): MenuItemConstructorOptions[] {
  const { send } = actions;
  const command = (c: MenuCommand) => () => send(c);
  const inProject = state.project;
  return [
    {
      label: options.appName,
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: actions.checkForUpdates },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: actions.openSettings },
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
      submenu: [
        { label: "New Card", accelerator: "CmdOrCtrl+N", enabled: inProject, click: command("new-card") },
        { label: "New Chat", accelerator: "CmdOrCtrl+Shift+N", enabled: inProject, click: command("new-chat") },
        { type: "separator" },
        { label: "Add Project…", accelerator: "CmdOrCtrl+O", click: command("add-project") },
        { type: "separator" },
        // The window decides: the pane with focus closes, or the window if no pane has it.
        { label: "Close Pane", accelerator: "CmdOrCtrl+W", click: command("close-pane") },
        { label: "Reopen Closed Pane", accelerator: "CmdOrCtrl+Shift+T", enabled: inProject && state.canReopenPane, click: command("reopen-pane") },
        { role: "close", label: "Close Window", accelerator: "CmdOrCtrl+Shift+W" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { role: "selectAll" },
        { type: "separator" },
        // ⌘K opens the same search; the board handles that one itself.
        { label: "Find Cards…", accelerator: "CmdOrCtrl+F", enabled: inProject, click: command("find") },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Command Palette…", accelerator: "CmdOrCtrl+P", click: command("command-palette") },
        { type: "separator" },
        ...SECTIONS.map(
          ({ section, label }, i): MenuItemConstructorOptions => ({
            label,
            type: "checkbox",
            checked: state.section === section,
            accelerator: `CmdOrCtrl+${i + 1}`,
            enabled: inProject,
            click: command(`section:${section}`),
          }),
        ),
        { type: "separator" },
        ...PANES.map(
          ({ pane, label }, i): MenuItemConstructorOptions => ({
            label,
            type: "checkbox",
            checked: !!state.panes?.[pane],
            accelerator: `Ctrl+Cmd+${i + 1}`,
            enabled: inProject,
            click: command(`pane:${pane}`),
          }),
        ),
        { label: "Reset Pane Layout", enabled: inProject, click: command("reset-panes") },
        { type: "separator" },
        { label: state.sidebarCollapsed ? "Show Sidebar" : "Hide Sidebar", accelerator: "Ctrl+Cmd+S", click: command("toggle-sidebar") },
        { type: "separator" },
        ...(options.dev ? ([{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }] as MenuItemConstructorOptions[]) : []),
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Project",
      submenu: [
        { label: "Switch Project…", enabled: state.projects > 0, click: command("switch-project") },
        { label: "Previous Project", accelerator: "Alt+CmdOrCtrl+Up", enabled: state.projects > 1, click: command("previous-project") },
        { label: "Next Project", accelerator: "Alt+CmdOrCtrl+Down", enabled: state.projects > 1, click: command("next-project") },
        { label: "All Projects", accelerator: "CmdOrCtrl+Shift+A", enabled: state.projects > 0, click: command("all-projects") },
        { type: "separator" },
        { label: "Open in VS Code", enabled: inProject, click: command("open-in-vscode") },
        { label: "Open in Finder", enabled: inProject, click: command("reveal-project") },
        { label: "Open on the Web", enabled: inProject, click: command("open-on-web") },
        { type: "separator" },
        { label: "Remove Project…", enabled: inProject, click: command("remove-project") },
      ],
    },
    { role: "windowMenu" },
  ];
}
