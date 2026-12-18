import { describe, expect, test } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";
import type { MenuCommand, MenuState } from "../src/ipc/contract";
import { INITIAL_MENU_STATE, menuTemplate } from "../src/main/menu-template";

const PROJECT: MenuState = {
  project: true,
  projects: 3,
  section: "list",
  panes: { board: true, chat: true, terminal: false, code: false, github: false, commands: false },
  sidebarCollapsed: false,
  canReopenPane: true,
};

function build(state: MenuState, dev = false) {
  const sent: MenuCommand[] = [];
  const template = menuTemplate(state, { send: (c) => sent.push(c), openSettings: () => {}, checkForUpdates: () => {} }, { appName: "kban", dev });
  return { template, sent };
}

/** Every item in the menu bar, submenus included. */
function items(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? items(item.submenu) : [])]);
}

const find = (template: MenuItemConstructorOptions[], label: string) => items(template).find((i) => i.label === label);

// The shortcuts Electron gives these roles on macOS, which the menu bar's own mustn't repeat.
const ROLE_ACCELERATORS: Record<string, string> = {
  undo: "CmdOrCtrl+Z",
  redo: "CmdOrCtrl+Shift+Z",
  cut: "CmdOrCtrl+X",
  copy: "CmdOrCtrl+C",
  paste: "CmdOrCtrl+V",
  pasteAndMatchStyle: "Alt+CmdOrCtrl+Shift+V",
  selectAll: "CmdOrCtrl+A",
  hide: "CmdOrCtrl+H",
  hideOthers: "Alt+CmdOrCtrl+H",
  quit: "CmdOrCtrl+Q",
  close: "CmdOrCtrl+W",
  minimize: "CmdOrCtrl+M",
  reload: "CmdOrCtrl+R",
  toggleDevTools: "Alt+CmdOrCtrl+I",
  resetZoom: "CmdOrCtrl+0",
  zoomIn: "CmdOrCtrl+Plus",
  zoomOut: "CmdOrCtrl+-",
  togglefullscreen: "Ctrl+Cmd+F",
};

/** An accelerator in one spelling, so "Cmd+Ctrl+S" and "Ctrl+CmdOrCtrl+S" compare equal. */
const normalize = (accelerator: string) =>
  accelerator
    .split("+")
    .map((k) => (k === "CmdOrCtrl" || k === "CommandOrControl" || k === "Command" ? "Cmd" : k === "Control" ? "Ctrl" : k === "Option" ? "Alt" : k))
    .sort()
    .join("+");

describe("the menu bar", () => {
  test("no two items share a shortcut, roles' own included", () => {
    const { template } = build(PROJECT, true);
    const seen = new Map<string, string>();
    for (const item of items(template)) {
      const accelerator = item.accelerator ?? (item.role ? ROLE_ACCELERATORS[item.role] : undefined);
      if (!accelerator) continue;
      const key = normalize(String(accelerator));
      const name = item.label ?? item.role ?? "?";
      expect(seen.get(key) ?? name).toBe(name);
      seen.set(key, name);
    }
    expect(seen.size).toBeGreaterThan(20);
  });

  test("leaves the editor's ⌥⌘ heading keys and the terminal's plain Control keys alone", () => {
    for (const item of items(build(PROJECT, true).template)) {
      const keys = item.accelerator ? normalize(String(item.accelerator)).split("+") : [];
      if (keys.includes("Alt") && keys.includes("Cmd")) expect(keys.at(-1)).not.toMatch(/^[0-6]$/);
      if (keys.includes("Ctrl")) expect(keys).toContain("Cmd");
    }
  });

  test("⌘P opens the command palette even outside a project", () => {
    const { template, sent } = build(INITIAL_MENU_STATE);
    const palette = find(template, "Command Palette…")!;
    expect(palette.accelerator).toBe("CmdOrCtrl+P");
    expect(palette.enabled).not.toBe(false);
    (palette.click as () => void)();
    expect(sent).toEqual(["command-palette"]);
    expect(find(build(PROJECT).template, "Switch Project…")?.accelerator).toBeUndefined();
  });

  test("the sidebar is ⌃⌘S, not ⇧⌘S (Save As)", () => {
    const { template } = build(PROJECT);
    expect(find(template, "Hide Sidebar")?.accelerator).toBe("Ctrl+Cmd+S");
    expect(items(template).some((i) => i.accelerator && normalize(String(i.accelerator)) === normalize("CmdOrCtrl+Shift+S"))).toBe(false);
    expect(find(build({ ...PROJECT, sidebarCollapsed: true }).template, "Show Sidebar")).toBeDefined();
  });

  test("⌘1–5 pick a section, with the one on screen checked; ⌃⌘1–6 show and hide panes", () => {
    const { template, sent } = build(PROJECT);
    const list = find(template, "List")!;
    expect(list.accelerator).toBe("CmdOrCtrl+2");
    expect(list.checked).toBe(true);
    expect(find(template, "Board")?.checked).toBe(false);
    expect(find(template, "Stats")?.accelerator).toBe("CmdOrCtrl+5");
    expect(find(template, "Agents Pane")).toMatchObject({ checked: true, accelerator: "Ctrl+Cmd+2" });
    expect(find(template, "Terminal Pane")?.checked).toBe(false);
    (find(template, "Documents")!.click as () => void)();
    (find(template, "Terminal Pane")!.click as () => void)();
    expect(find(template, "Commands Pane")).toMatchObject({ checked: false, accelerator: "Ctrl+Cmd+6" });
    (find(template, "Commands Pane")!.click as () => void)();
    (find(template, "New Card")!.click as () => void)();
    expect(sent).toEqual(["section:docs", "pane:terminal", "pane:commands", "new-card"]);
  });

  test("project items are disabled with no project on screen", () => {
    const { template } = build(INITIAL_MENU_STATE);
    for (const label of ["New Card", "New Chat", "Find Cards…", "Board", "Agents Pane", "Reopen Closed Pane", "Open in VS Code", "Remove Project…", "Switch Project…", "Next Project"]) {
      expect(find(template, label)?.enabled).toBe(false);
    }
    expect(find(template, "Add Project…")?.enabled).not.toBe(false);
    expect(find(template, "Close Pane")?.enabled).not.toBe(false);
  });

  test("close and reopen panes, and close the window with ⇧⌘W", () => {
    const { template } = build(PROJECT);
    expect(find(template, "Close Pane")?.accelerator).toBe("CmdOrCtrl+W");
    expect(find(template, "Reopen Closed Pane")).toMatchObject({ accelerator: "CmdOrCtrl+Shift+T", enabled: true });
    expect(find(template, "Close Window")).toMatchObject({ role: "close", accelerator: "CmdOrCtrl+Shift+W" });
    expect(find(build({ ...PROJECT, canReopenPane: false }).template, "Reopen Closed Pane")?.enabled).toBe(false);
  });

  test("View > Reset Pane Layout puts the panes back in a row", () => {
    const { template, sent } = build(PROJECT);
    (find(template, "Reset Pane Layout")!.click as () => void)();
    expect(sent).toEqual(["reset-panes"]);
    expect(find(build(INITIAL_MENU_STATE).template, "Reset Pane Layout")?.enabled).toBe(false);
  });

  test("development builds add Reload and the developer tools", () => {
    expect(items(build(PROJECT, true).template).some((i) => i.role === "toggleDevTools")).toBe(true);
    expect(items(build(PROJECT, false).template).some((i) => i.role === "toggleDevTools")).toBe(false);
  });
});
