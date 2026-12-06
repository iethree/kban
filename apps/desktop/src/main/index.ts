import { app, BrowserWindow, dialog, ipcMain, net, powerMonitor, protocol, safeStorage, shell } from "electron";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ORIGIN } from "@kban/shared/domains";
import { pathToFileURL } from "node:url";
import type { EventName, InvokeChannel, MainApi, MainEvents } from "../ipc/contract";
import { APP_ORIGIN, APP_SCHEME, resolveAsset } from "./assets";
import { BoardSync, projectGet } from "./board-sync";
import { migrate } from "./db";
import { buildMenu } from "./menu";
import { addProject, ProjectRegistry, type Sealer } from "./registry";
import { apiKeyFormatProblem, checkApiKey, SettingsStore } from "./settings";

app.setName("kban");
// A separate profile for development and checks, so they don't touch the real one.
if (process.env.KBAN_USER_DATA) app.setPath("userData", process.env.KBAN_USER_DATA);

// The build writes dist/main.cjs, dist/preload.cjs and dist/renderer/ inside the app. (Not __dirname:
// the bundler fixes that to the source folder.)
const DIST = join(app.getAppPath(), "dist");
const RENDERER = join(DIST, "renderer");

/** `--smoke=<file.png>`: load the window, save a screenshot and quit. Used to check a build. */
const smokeShot = process.argv.find((a) => a.startsWith("--smoke="))?.slice("--smoke=".length);
/** `--route=/settings`: open the main window on another page, e.g. to check it with --smoke. */
const startRoute = process.argv.find((a) => a.startsWith("--route=/"))?.slice("--route=".length) ?? "/";

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);

/** Registers the handler for one renderer call. */
function handle<C extends InvokeChannel>(channel: C, fn: (...args: Parameters<MainApi[C]>) => ReturnType<MainApi[C]> | Promise<ReturnType<MainApi[C]>>) {
  ipcMain.handle(channel, (event, ...args) => {
    // Only our own pages may call in.
    if (!event.senderFrame?.url.startsWith(APP_ORIGIN)) throw new Error("Not allowed");
    return fn(...(args as Parameters<MainApi[C]>));
  });
}

/** Sends an event to every window. */
function broadcast<E extends EventName>(event: E, payload: MainEvents[E]) {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(event, payload);
}

let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;

/** Links to the web open in the browser; the app never opens other windows or leaves its origin. */
function keepInApp(win: BrowserWindow) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith(APP_ORIGIN)) return;
    event.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
}

const SECURE_PREFERENCES = {
  preload: join(DIST, "preload.cjs"),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  spellcheck: true,
} as const;

/** The settings window: one at a time, brought forward if it's already open. */
function openSettings() {
  if (settingsWindow) return settingsWindow.focus();
  const win = new BrowserWindow({
    width: 760,
    height: 560,
    minWidth: 620,
    minHeight: 420,
    title: "Settings",
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 17 },
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    fullscreenable: false,
    webPreferences: SECURE_PREFERENCES,
  });
  settingsWindow = win;
  win.on("closed", () => {
    if (settingsWindow === win) settingsWindow = null;
  });
  keepInApp(win);
  win.once("ready-to-show", () => win.show());
  void win.loadURL(`${APP_ORIGIN}/settings`);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 17 },
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    webPreferences: SECURE_PREFERENCES,
  });
  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  keepInApp(win);

  win.once("ready-to-show", () => {
    if (!smokeShot) win.show();
  });
  if (smokeShot) {
    win.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        const image = await win.webContents.capturePage();
        await writeFile(smokeShot, image.toPNG());
        app.quit();
      }, 1500);
    });
  }
  void win.loadURL(`${APP_ORIGIN}${startRoute}`);
}

app.whenReady().then(() => {
  protocol.handle(APP_SCHEME, (request) => {
    const asset = resolveAsset(RENDERER, request.url);
    if (!asset) return new Response("Not found", { status: 404 });
    return net.fetch(pathToFileURL(asset.path).toString()).then(
      (res) => new Response(res.body, { status: res.status, headers: { "Content-Type": asset.type } }),
    );
  });

  handle("app:info", () => ({ version: app.getVersion(), platform: process.platform }));

  const db = new DatabaseSync(join(app.getPath("userData"), "kban.db"));
  migrate(db);
  // safeStorage encrypts with a secret it keeps in the macOS Keychain, so the database alone can't open a key.
  const sealer: Sealer = {
    seal: (plain) => safeStorage.encryptString(plain),
    open: (sealed) => safeStorage.decryptString(Buffer.from(sealed)),
  };
  const registry = new ProjectRegistry(db, sealer, process.env.KBAN_ORIGIN || ORIGIN);
  handle("projects:list", () => registry.list());
  handle("projects:chooseFolder", async () => {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    const options: Electron.OpenDialogOptions = { title: "Add Project", buttonLabel: "Add", properties: ["openDirectory", "createDirectory"] };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = result.filePaths[0];
    return result.canceled || !path ? null : registry.inspect(path);
  });
  handle("projects:add", (request) => addProject(registry, request));

  const boards = new BoardSync(registry, {
    state: (projectId, state) => broadcast("board:state", { projectId, state }),
    activity: (projectId, entries) => broadcast("board:activity", { projectId, entries }),
    projectsChanged: () => broadcast("projects:changed", null),
  });
  handle("projects:remove", (id) => {
    boards.close(id);
    registry.remove(id);
  });
  handle("board:open", (id) => boards.open(id));
  handle("board:close", (id) => boards.close(id));
  handle("board:dispatch", (id, op) => boards.dispatch(id, op));
  handle("board:retry", (id) => boards.retry(id));
  handle("board:setKey", (id, key) => boards.setKey(id, key));
  handle("board:get", (id, path) => projectGet(registry, id, path));
  handle("board:wake", () => boards.wakeAll());

  const settings = new SettingsStore(db, sealer);
  handle("settings:open", () => openSettings());
  handle("settings:get", () => ({
    app: settings.appView(),
    projects: registry.list().map((project) => ({ project, settings: settings.project(project.id) })),
  }));
  handle("settings:setProject", (id, patch) => {
    const next = settings.setProject(id, patch);
    broadcast("settings:changed", null);
    return next;
  });
  handle("settings:setApiKey", async (key) => {
    if (key !== null) {
      // Check the key before storing it, so a typo doesn't replace a key that works.
      const problem = apiKeyFormatProblem(key) ?? (await checkApiKey(key.trim()));
      if (problem) return { ok: false, error: problem };
    }
    settings.setApiKey(key);
    broadcast("settings:changed", null);
    return { ok: true, app: settings.appView() };
  });

  powerMonitor.on("resume", () => boards.wakeAll());
  app.on("before-quit", () => boards.closeAll());

  buildMenu(() => mainWindow, openSettings);
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || smokeShot) app.quit();
});
