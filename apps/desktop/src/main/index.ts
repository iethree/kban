import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, protocol, safeStorage, screen, shell } from "electron";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ORIGIN } from "@kban/shared/domains";
import { pathToFileURL } from "node:url";
import type { DesktopProject, EventName, InvokeChannel, MainApi, MainEvents } from "../ipc/contract";
import type { Op } from "@kban/shared/types";
import { APP_ORIGIN, APP_SCHEME, rendererCsp, resolveAsset } from "./assets";
import { BoardSync, projectGet, projectUpload } from "./board-sync";
import { migrate } from "./db";
import { buildMenu } from "./menu";
import { contextMenuTemplate, textMenuTemplate } from "./context-menu";
import { shouldReveal } from "./open-path";
import { addProject, ProjectRegistry, type Sealer } from "./registry";
import { SettingsStore } from "./settings";
import { SETTINGS_MIN, settingsBounds } from "./settings-window";
import { locateClaude, locateCodex, loginShellPath, type ClaudeCli } from "./claude-cli";
import { codexHistory, codexQuery, listCodexModels, readCodexRateLimits } from "./agents/codex";
import { listClaudeModels, ModelLists } from "./agents/model-lists";
import { AgentRuntime, RuntimeError } from "./agents/runtime";
import { SessionStore, startOfDay } from "./agents/store";
import { AgentStatuses } from "./agents/status";
import { CardClaimedError, CardWorkers } from "./agents/workers";
import { children } from "./agents/processes";
import { boardMcpServer, directorMcpServer, supervisorMcpServer } from "./agents/mcp";
import { Supervisor } from "./agents/supervisor";
import { Director, DIRECTOR_PROJECT_ID } from "./agents/director";
import { projectOverview } from "./overview";
import { leftoverInputNeededOps, spendLabel, staleRunOps } from "./attention";
import { appIconPng } from "./icon";
import { Presence } from "./presence";
import { BoardNotices } from "./notifications";
import { availableUpdate, checkForUpdates, startUpdateChecks } from "./updater";
import { registerTerminals } from "./terminal-ipc";
import { vscodeUrl } from "./editor";
import { FilesError, registerFiles, resolveOpenable, tempRoots } from "./files";
import { subagentsOf } from "../ipc/subagents";
import { readAnswers } from "../ipc/questions";
import { registerGithub } from "./github";
import { registerWorktrees } from "./worktrees-ipc";
import { homedir, hostname, userInfo } from "node:os";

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

/** Whether a URL is one of the app's own pages. An exact origin match: "app://kban.other" isn't. */
function isAppUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    // Node gives custom schemes a "null" origin, so compare the parts.
    const u = new URL(url);
    return `${u.protocol}//${u.host}` === APP_ORIGIN;
  } catch {
    return false;
  }
}

/** Registers the handler for one renderer call. */
function handle<C extends InvokeChannel>(channel: C, fn: (...args: Parameters<MainApi[C]>) => ReturnType<MainApi[C]> | Promise<ReturnType<MainApi[C]>>) {
  ipcMain.handle(channel, (event, ...args) => {
    // Only our own pages may call in.
    if (!isAppUrl(event.senderFrame?.url)) throw new Error("Not allowed");
    return fn(...(args as Parameters<MainApi[C]>));
  });
}

/** Sends an event to every window. */
function broadcast<E extends EventName>(event: E, payload: MainEvents[E]) {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(event, payload);
}

let mainWindow: BrowserWindow | null = null;
let onMainWindowClosed = () => {};
let settingsWindow: BrowserWindow | null = null;

/** Links to the web open in the browser; the app never opens other windows or leaves its origin. */
function keepInApp(win: BrowserWindow) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  // Right-clicks the page leaves alone: the text menu, in fields, on selections and on links.
  win.webContents.on("context-menu", (_event, params) => {
    const contents = win.webContents;
    const template = textMenuTemplate(params, {
      replaceMisspelling: (word) => contents.replaceMisspelling(word),
      learnSpelling: (word) => contents.session.addWordToSpellCheckerDictionary(word),
      copyLink: (url) => clipboard.writeText(url),
    });
    if (template.length) Menu.buildFromTemplate(template).popup({ window: win });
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
/** Set once the app has started: reads the agent CLIs' models again when Settings opens. */
let onSettingsOpen = () => {};

function openSettings() {
  onSettingsOpen();
  if (settingsWindow) return settingsWindow.focus();
  // Most of the screen the main window is on (or the one under the pointer), centred there.
  const display = mainWindow ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const bounds = settingsBounds(display.workArea);
  const win = new BrowserWindow({
    ...bounds,
    minWidth: Math.min(SETTINGS_MIN.width, bounds.width),
    minHeight: Math.min(SETTINGS_MIN.height, bounds.height),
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
    if (mainWindow !== win) return;
    mainWindow = null;
    onMainWindowClosed();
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

app.whenReady().then(async () => {
  // Exercise the unpacked native module and its spawn-helper under the release's hardened runtime.
  if (smokeShot && app.isPackaged) {
    try {
      const pty = require("node-pty") as typeof import("node-pty");
      const child = pty.spawn("/usr/bin/true", [], {});
      await new Promise<void>((resolve, reject) => {
        child.onExit(({ exitCode, signal }) => (exitCode || signal ? reject(new Error("node-pty smoke test failed")) : resolve()));
      });
    } catch (error) {
      console.error(error);
      return app.exit(1);
    }
  }

  // The boards' servers, which pages may show images from; set once the projects are loaded.
  let imageOrigins: () => string[] = () => [];
  protocol.handle(APP_SCHEME, (request) => {
    const asset = resolveAsset(RENDERER, request.url);
    if (!asset) return new Response("Not found", { status: 404 });
    const headers: Record<string, string> = { "Content-Type": asset.type };
    if (asset.type.startsWith("text/html")) headers["Content-Security-Policy"] = rendererCsp(imageOrigins());
    return net.fetch(pathToFileURL(asset.path).toString()).then((res) => new Response(res.body, { status: res.status, headers }));
  });

  handle("app:info", () => ({ version: app.getVersion(), platform: process.platform }));
  handle("app:update", () => availableUpdate());
  handle("app:checkForUpdates", () => void checkForUpdates({ manual: true }));
  // The window the user is working in: the one a renderer's menu or question belongs to.
  const activeWindow = () => BrowserWindow.getFocusedWindow() ?? mainWindow;
  handle("app:contextMenu", (items, at) => {
    const win = activeWindow();
    if (!win) return null;
    return new Promise<string | null>((done) => {
      let picked: string | null = null;
      const menu = Menu.buildFromTemplate(contextMenuTemplate(items, (id) => ((picked = id), done(id))));
      // Opened from the keyboard: at the row, in window points, not wherever the pointer is.
      const zoom = win.webContents.getZoomFactor();
      const position =
        at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: Math.round(at.x * zoom), y: Math.round(at.y * zoom) } : {};
      // Electron calls the item's click before the close callback, but leave a moment to be sure.
      menu.popup({ window: win, ...position, callback: () => setTimeout(() => done(picked), 0) });
    });
  });
  handle("app:confirm", async (request) => {
    const win = activeWindow();
    const options: Electron.MessageBoxOptions = {
      type: "warning",
      message: String(request.message),
      ...(request.detail ? { detail: String(request.detail) } : {}),
      buttons: [String(request.confirm), "Cancel"],
      // Return shouldn't confirm something that can't be taken back.
      defaultId: request.destructive ? 1 : 0,
      cancelId: 1,
      noLink: true,
    };
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return response === 0;
  });
  handle("app:closeWindow", () => activeWindow()?.close());

  const db = new DatabaseSync(join(app.getPath("userData"), "kban.db"));
  migrate(db);
  // Older versions kept project keys in the database, sealed by safeStorage with a secret it keeps in
  // the macOS Keychain. Keys live in each repository's .kban file now: move any left in the database there.
  const sealer: Sealer = { open: async (sealed) => (await safeStorage.decryptStringAsync(Buffer.from(sealed))).result };
  const registry = new ProjectRegistry(db, sealer, process.env.KBAN_ORIGIN || ORIGIN);
  const keyExport = await registry.exportKeys();
  if (keyExport.exported.length) console.log(`kban: moved ${keyExport.exported.length} project key(s) from the app's database to their .kban files.`);
  imageOrigins = () => [process.env.KBAN_ORIGIN || ORIGIN, ...registry.list().map((p) => p.origin)];
  handle("projects:list", () => registry.list());
  handle("projects:chooseFolder", async () => {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    const options: Electron.OpenDialogOptions = { title: "Add Project", buttonLabel: "Add", properties: ["openDirectory", "createDirectory", "multiSelections"] };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths.map((path) => registry.inspect(path));
  });
  handle("projects:add", (request) => addProject(registry, request));
  const terminals = registerTerminals({
    handle,
    emit: broadcast,
    repoPath: (id) => registry.get(id)?.repoPath ?? null,
    initDir: join(app.getPath("userData"), "shell-init"),
  });
  registerGithub({ handle, repoPath: (id) => registry.get(id)?.repoPath ?? null });

  // Set once agents are wired up: puts right this Mac's stale run badges when a board connects.
  let boardConnected: (projectId: string) => void = () => {};
  // Set once notifications are wired up: a removed project's board is forgotten.
  let forgetBoardNotices: (projectId: string) => void = () => {};
  const cleaned = new Set<string>();
  const boards = new BoardSync(registry, {
    state: (projectId, state) => {
      broadcast("board:state", { projectId, state });
      if (state.status !== "open") cleaned.delete(projectId);
      else if (state.doc && !cleaned.has(projectId)) {
        cleaned.add(projectId);
        boardConnected(projectId);
      }
    },
    activity: (projectId, entries) => broadcast("board:activity", { projectId, entries }),
    projectsChanged: () => broadcast("projects:changed", null),
  });
  handle("projects:remove", (id) => {
    boards.close(id);
    forgetBoardNotices(id);
    terminals.closeProject(id);
    registry.remove(id);
  });
  // Every board in the app has a key, so only people with it can add the cards agents here run.
  // Projects added before that get one now, or when their board is next online. Making the first
  // key disconnects everyone without one, this app included: connect again with the new key.
  const protectBoard = (id: string) =>
    void registry.protect(id).then(
      (made) => {
        if (made && boards.status(id) === "locked") boards.retry(id);
      },
      (err) => console.warn(`kban: couldn't protect board ${id} with a key:`, err),
    );
  for (const project of registry.list()) if (!registry.key(project.id)) protectBoard(project.id);
  boards.onStatus((id, status) => {
    if (status === "open" && !registry.key(id)) protectBoard(id);
  });
  handle("board:open", (id) => boards.open(id));
  handle("board:close", (id) => boards.close(id));
  handle("board:dispatch", (id, op) => boards.dispatch(id, op));
  handle("board:retry", (id) => boards.retry(id));
  handle("board:setKey", (id, key) => boards.setKey(id, key));
  handle("board:get", (id, path) => projectGet(registry, id, path));
  handle("board:upload", (id, file) => projectUpload(registry, id, file));
  handle("board:wake", () => boards.wakeAll());

  const settings = new SettingsStore(db);
  // A packaged app has its icon in the bundle; running from source shows Electron's unless it's set here.
  // A colour picked in Settings is drawn here too, since the bundle's icon is the default ink. macOS shows
  // the bundle's icon again while the app isn't running.
  const showDockIcon = (color: string | null) => app.dock?.setIcon(nativeImage.createFromBuffer(appIconPng(512, color ?? undefined)));
  if (!app.isPackaged || settings.iconColor()) showDockIcon(settings.iconColor());
  // An app opened from the Finder gets a short PATH: take a login shell's, so claude and the tools
  // agents run (git, bun, …) are found as in a terminal.
  const shellPath = await loginShellPath();
  if (shellPath) process.env.PATH = [...new Set([...shellPath.split(":"), ...(process.env.PATH ?? "").split(":")])].filter(Boolean).join(":");
  let claude: ClaudeCli | null = await locateClaude(process.env.PATH ?? "", homedir());
  let codex: ClaudeCli | null = await locateCodex(process.env.PATH ?? "", homedir());
  const clientApp = `kban-desktop/${app.getVersion()}`;
  // ESM-only, and kept out of the bundle (see scripts/build.ts), so it's imported at runtime.
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  /** Each CLI's models, read from it in the background; the pickers update when they arrive. */
  const modelLists = new ModelLists({
    read: {
      claude: () => (claude && settings.providers().claude ? listClaudeModels((params) => sdk.query(params), claude.path, process.env, clientApp) : null),
      codex: () => (codex && settings.providers().codex ? listCodexModels(codex.path, process.env, clientApp) : null),
    },
    onChange: () => broadcast("settings:changed", null),
  });
  void modelLists.refresh();
  // Opening Settings reads them again, so a CLI updated since launch shows its new models.
  onSettingsOpen = () => void modelLists.refresh();
  const appView = () => ({
    claude,
    codex,
    providers: settings.providers(),
    claudeModels: modelLists.get("claude"),
    codexModels: codex ? modelLists.get("codex") : [],
    defaults: settings.defaults(),
    iconColor: settings.iconColor(),
    userName: settings.userName(),
    notifications: settings.notifications(),
  });
  handle("app:workspace", () => settings.workspace());
  handle("app:setWorkspace", (patch) => settings.setWorkspace(patch));
  handle("settings:open", () => openSettings());
  handle("settings:checkClaude", async () => {
    claude = await locateClaude(process.env.PATH ?? "", homedir());
    codex = await locateCodex(process.env.PATH ?? "", homedir());
    await modelLists.refresh();
    broadcast("settings:changed", null);
    return appView();
  });
  handle("settings:setProviders", (patch) => {
    const before = settings.providers();
    const next = settings.setProviders(patch);
    // A CLI turned on is asked for its models again: they may have changed while it was off.
    const turnedOn = (["claude", "codex"] as const).filter((p) => next[p] && !before[p]);
    if (turnedOn.length) void modelLists.refresh(...turnedOn);
    broadcast("settings:changed", null);
    return next;
  });
  handle("settings:get", () => ({
    app: appView(),
    projects: registry.list().map((project) => ({ project, settings: settings.project(project.id) })),
    director: settings.project(DIRECTOR_PROJECT_ID),
  }));
  handle("settings:setDefaults", (patch) => {
    const next = settings.setDefaults(patch);
    broadcast("settings:changed", null);
    return next;
  });
  handle("settings:setIconColor", (color) => {
    const next = settings.setIconColor(color);
    showDockIcon(next);
    broadcast("settings:changed", null);
    return next;
  });
  handle("settings:setUserName", (name) => {
    const next = settings.setUserName(name);
    broadcast("settings:changed", null);
    return next;
  });
  handle("settings:setNotifications", (patch) => {
    const next = settings.setNotifications(patch);
    broadcast("settings:changed", null);
    return next;
  });
  /** Main-process code that follows a project's settings, e.g. its running supervisor. */
  const projectSettingsListeners = new Set<(projectId: string) => void>();
  handle("settings:setProject", (id, patch) => {
    const next = settings.setProject(id, patch);
    for (const listener of projectSettingsListeners) listener(id);
    broadcast("settings:changed", null);
    return next;
  });

  powerMonitor.on("resume", () => boards.wakeAll());

  const sessions = new SessionStore(db);
  const runtime = new AgentRuntime({
    query: (params) => sdk.query(params),
    store: sessions,
    claudeExecutable: () => claude?.path ?? null,
    codex: { executable: () => codex?.path ?? null, query: codexQuery, rateLimits: (path) => readCodexRateLimits(path, process.env, clientApp) },
    providers: () => settings.providers(),
    clientApp,
    defaults: () => settings.defaults(),
    // Limits raised or lowered in Settings apply to running sessions from their next turn.
    settings: (projectId) => (registry.get(projectId) || projectId === DIRECTOR_PROJECT_ID ? settings.project(projectId) : null),
  });
  runtime.on((event) => broadcast("agent:event", event));
  const statuses = new AgentStatuses({ runtime, sessions });
  statuses.on((status) => broadcast("agent:status", status));
  const failure = (err: unknown) => {
    if (err instanceof RuntimeError) return { ok: false as const, error: err.message };
    console.error(err);
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  };
  handle("agents:list", (filter) => sessions.list(filter));
  handle("agents:statuses", (filter) => statuses.list({ projectId: filter.projectId }));
  handle("agents:seen", (id) => statuses.markSeen(id));
  handle("agents:start", (request) => {
    const choice = {
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
    };
    if (request.projectId === DIRECTOR_PROJECT_ID) {
      try {
        return { ok: true, session: director.start({ prompt: request.prompt ?? "", title: request.title, resume: request.resume, fork: request.fork, resumeAt: request.resumeAt, ...choice }) };
      } catch (err) {
        return failure(err);
      }
    }
    const project = registry.get(request.projectId);
    if (!project) return { ok: false, error: "That project isn't in the app." };
    try {
      const session = runtime.start({
        projectId: project.id,
        cardId: request.cardId ?? null,
        // A new chat from the sessions pane isn't a card's worker, so it doesn't count toward the
        // project's worker limit. Resumed and forked sessions keep the role they had.
        ...(request.resume ? {} : { role: request.cardId ? ("worker" as const) : ("chat" as const) }),
        cwd: project.repoPath,
        settings: settings.project(project.id),
        ...(request.prompt ? { prompt: request.prompt } : {}),
        ...(request.title ? { title: request.title } : {}),
        ...(request.resume ? { resume: request.resume, fork: !!request.fork } : {}),
        ...(request.resume && request.fork && request.resumeAt ? { resumeAt: request.resumeAt } : {}),
        ...choice,
      });
      return { ok: true, session };
    } catch (err) {
      return failure(err);
    }
  });
  handle("agents:send", async (id, text) => {
    try {
      // A card's worker, running or settled: its worktree is put back if it went (see CardWorkers.message).
      const worker = sessions.get(id);
      if (worker?.cardId && worker.role === "worker" && registry.get(worker.projectId)) {
        await workers.message(worker, text);
        return { ok: true };
      }
      // The supervisor notes that this message is the user's: it may start cards made for it.
      if (runtime.isLive(id)) {
        if (sessions.get(id)?.role === "supervisor") supervisor.fromUser(id, text);
        else runtime.send(id, text);
      } else {
        // A finished or stopped session: pick it up again with this message.
        const session = sessions.get(id);
        if (session?.role === "director") {
          director.start({ prompt: text, resume: id });
          return { ok: true };
        }
        if (!session || !registry.get(session.projectId)) return { ok: false, error: "That session's project isn't in the app." };
        if (session.role === "supervisor") {
          // The supervisor only runs with its tools: start it again, then pass the message on.
          const state = supervisor.play(session.projectId);
          if (state.sessionId) supervisor.fromUser(state.sessionId, text);
        } else if (session.cardId && session.role === "worker") workers.resume(session, text);
        else runtime.start({ projectId: session.projectId, cwd: session.cwd, settings: settings.project(session.projectId), resume: id, prompt: text });
      }
      return { ok: true };
    } catch (err) {
      return failure(err);
    }
  });
  handle("agents:interrupt", (id) => runtime.interrupt(id));
  handle("agents:stop", (id) => {
    workers.cancelPendingResume(id);
    runtime.stop(id);
  });
  handle("agents:approvals", () => runtime.pendingApprovals());
  handle("agents:respond", (approvalId, allow, message, always) => runtime.respond(approvalId, allow, message, always));
  handle("agents:answer", (approvalId, answers) => {
    const read = readAnswers(answers);
    return read ? runtime.answer(approvalId, read) : false;
  });
  handle("agents:toolCalls", (id) => sessions.toolCalls(id));
  const boardAccess = {
    doc: (id: string) => boards.open(id).doc,
    online: (id: string) => boards.status(id) === "open",
    dispatch: (id: string, op: Op, agentName?: string) => boards.dispatch(id, op, agentName),
  };
  const workers = new CardWorkers({
    runtime,
    sessions,
    board: boardAccess,
    project: (id) => registry.get(id),
    settings: (id) => settings.project(id),
    person: userInfo().username,
    machine: hostname().replace(/\.local$/, ""),
    mcpServer: (handlers) => boardMcpServer(sdk, handlers),
  });
  const supervisor = new Supervisor({
    runtime,
    sessions,
    workers,
    board: boardAccess,
    project: (id) => registry.get(id),
    settings: (id) => settings.project(id),
    hasKey: (id) => registry.key(id) !== null,
    mcpServer: (handlers) => supervisorMcpServer(sdk, handlers),
  });
  registerWorktrees({
    handle,
    workers,
    projectIds: () => registry.list().map((p) => p.id),
    confirm: async ({ message, detail }) => {
      const options = { type: "warning" as const, message, detail, buttons: ["Delete", "Cancel"], defaultId: 1, cancelId: 1 };
      const win = BrowserWindow.getFocusedWindow();
      return (await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))).response === 0;
    },
    trash: (path) => shell.trashItem(path),
  });
  // Landings a crash or quit cut short are finished or undone before anything else lands.
  void workers.recoverLandings().catch((err) => console.warn("kban: recovering landings failed:", err));
  supervisor.onChange((state) => broadcast("supervisor:state", state));
  // A new compaction point applies to a running supervisor straight away.
  projectSettingsListeners.add((projectId) => supervisor.settingsChanged(projectId));
  // Offline boards pause their supervisor; it plays again when the board is back.
  boards.onStatus((projectId, status) => supervisor.boardStatus(projectId, status));
  // Cards added to the to-do column go to a running supervisor, which decides what to start.
  boards.onDoc((projectId, doc) => supervisor.boardChanged(projectId, doc));
  // A card that's finished or deleted gets its worktree tidied (work that hasn't landed stays).
  boards.onDoc((projectId, doc) => workers.boardChanged(projectId, doc));
  const overviewOf = (project: DesktopProject) => {
    const since = startOfDay(Date.now());
    return projectOverview({
      project,
      doc: boards.open(project.id).doc,
      boardStatus: boards.status(project.id),
      supervisor: supervisor.state(project.id).status,
      statuses: statuses.list({ projectId: project.id }).slice(0, 200),
      spentToday: sessions.spentSince(project.id, since),
      startOfDay: since,
    });
  };
  handle("overview:get", () => registry.list().map(overviewOf));
  const director = new Director({
    runtime,
    supervisor,
    board: boardAccess,
    projects: () => registry.list(),
    overview: (id) => {
      const project = registry.get(id);
      return project ? overviewOf(project) : null;
    },
    settings: () => settings.project(DIRECTOR_PROJECT_ID),
    cwd: app.getPath("userData"),
    mcpServer: (handlers) => directorMcpServer(sdk, handlers),
  });
  handle("supervisor:state", (projectId) => supervisor.state(projectId));
  handle("supervisor:command", (projectId, prompt) => {
    try {
      return { ok: true, state: supervisor.command(projectId, prompt) };
    } catch (err) {
      return failure(err);
    }
  });
  handle("supervisor:play", (projectId) => {
    try {
      return { ok: true, state: supervisor.play(projectId) };
    } catch (err) {
      return failure(err);
    }
  });
  handle("supervisor:pause", (projectId) => supervisor.pause(projectId));
  handle("supervisor:stop", (projectId) => supervisor.stop(projectId));
  handle("agents:startCard", async (projectId, cardId, force) => {
    try {
      return { ok: true, session: await workers.start(projectId, cardId, { force: !!force }) };
    } catch (err) {
      if (err instanceof CardClaimedError) return { ok: false, error: err.message, claimedBy: err.assignee };
      return failure(err);
    }
  });
  handle("agents:history", async (id) => {
    const session = sessions.get(id);
    if (!session) return [];
    if (session.provider === "codex") {
      if (!session.externalId || !codex) return [];
      // The app's own tools show under their server's name, as Claude Code names them.
      const server = session.role === "supervisor" ? "kban_supervisor" : session.role === "director" ? "kban_director" : "kban";
      return codexHistory(codex.path, session.externalId, { cwd: session.cwd, env: process.env, clientApp, sessionId: id, toolServer: () => server }).catch((err) => {
        console.warn("Couldn't read a Codex session's history", err);
        return [];
      });
    }
    const dir = session.cwd;
    const messages: unknown[] = await sdk.getSessionMessages(id, { dir });
    // Each subagent's transcript is saved apart from the session's; its messages carry the id of the
    // tool call that spawned it, so the chat files them under that call.
    const agents = await sdk.listSubagents(id, { dir }).catch(() => []);
    for (const agentId of agents) messages.push(...(await sdk.getSubagentMessages(id, agentId, { dir }).catch(() => [])));
    return messages;
  });
  handle("agents:subagents", async (ids) => {
    const found: Record<string, ReturnType<typeof subagentsOf>> = {};
    await Promise.all(
      ids.map(async (id) => {
        const session = sessions.get(id);
        if (!session || session.provider !== "claude") return;
        try {
          // Only a session that saved subagent transcripts has its own transcript read.
          if (!(await sdk.listSubagents(id, { dir: session.cwd })).length) return;
          const top = subagentsOf(await sdk.getSessionMessages(id, { dir: session.cwd })).filter((s) => !s.parentToolUseId);
          if (top.length) found[id] = top;
        } catch (err) {
          console.warn("Couldn't read a session's subagents", err);
        }
      }),
    );
    return found;
  });
  handle("agents:setModel", (id, patch) => runtime.setModel(id, patch));
  handle("agents:planUsage", () => runtime.planUsage());
  handle("agents:codexPlanUsage", () => runtime.codexPlanUsage());
  /**
   * Where files may be opened from, or shown in the chat: the project's repository (its worktrees
   * live in its .git folder), worktrees the app made elsewhere, and the OS's temporary folders,
   * where agents leave screenshots. Nothing else, e.g. not ~/.ssh.
   */
  const openRoots = (projectId: string): string[] => {
    const project = registry.get(projectId);
    if (!project) return tempRoots();
    return [project.repoPath, ...sessions.worktreesOf(projectId).map((w) => w.path), ...tempRoots()];
  };
  /** The real path to open, or why it can't be. Relative paths are from the repository. */
  const openable = async (projectId: string, path: string): Promise<{ ok: true; full: string } | { ok: false; error: string }> => {
    try {
      return { ok: true, full: await resolveOpenable(path, openRoots(projectId), registry.get(projectId)?.repoPath) };
    } catch (err) {
      return { ok: false, error: err instanceof FilesError ? err.message : String(err) };
    }
  };
  registerFiles({ handle, repoPath: (id) => registry.get(id)?.repoPath ?? null, openRoots });
  handle("app:openPath", async (projectId, path) => {
    const found = await openable(projectId, path);
    if (!found.ok) return found;
    // Paths come from agents' tool calls: anything macOS would run is shown in the Finder instead.
    const info = await stat(found.full).catch(() => null);
    if (!info) return { ok: false, error: "That file isn't there any more." };
    if (shouldReveal(found.full, { isDirectory: info.isDirectory(), mode: info.mode })) {
      shell.showItemInFolder(found.full);
      return { ok: true };
    }
    const error = await shell.openPath(found.full);
    return error ? { ok: false, error } : { ok: true };
  });
  handle("app:openInVSCode", async (projectId, path) => {
    const found = await openable(projectId, typeof path === "string" ? path : ".");
    if (!found.ok) return found;
    try {
      await shell.openExternal(vscodeUrl(found.full));
      return { ok: true };
    } catch {
      return { ok: false, error: "Couldn't open VS Code. Is it installed?" };
    }
  });
  // Sessions that were working when the app quit carry on (workers once their board is online);
  // supervisors wait for play.
  supervisor.settleAfterRestart();
  runtime.resumeInterrupted(
    (projectId) => (registry.get(projectId) || projectId === DIRECTOR_PROJECT_ID ? settings.project(projectId) : null),
    (session, prompt) =>
      session.role === "director"
        ? director.start({ prompt, resume: session.id })
        : session.cardId && session.role === "worker"
          ? workers.resumeAfterRestart(session, prompt)
          : null,
  );

  const machine = hostname().replace(/\.local$/, "");
  boardConnected = (projectId) => {
    const doc = boards.open(projectId).doc;
    if (!doc) return;
    // Workers that were working when the app quit, waiting for the board (before the badges are put right).
    workers.boardOnline(projectId);
    const stale = [
      ...staleRunOps(doc, machine, (id) => sessions.get(id), (id) => runtime.isLive(id)),
      ...leftoverInputNeededOps(doc, machine),
    ];
    for (const op of stale) boards.dispatch(projectId, op);
    // Worktrees left by cards finished or deleted while the app wasn't watching.
    void workers.sweep(projectId);
  };
  for (const project of registry.list()) if (boards.status(project.id) === "open") boardConnected(project.id);

  handle("agents:spend", (projectId) => {
    const today = sessions.spentSince(projectId, startOfDay(Date.now()));
    const { dailyBudgetUsd } = settings.project(projectId);
    return { today, dailyBudget: dailyBudgetUsd, label: spendLabel(today, dailyBudgetUsd) };
  });

  /** Sends an event to the main window once it has loaded: a new window needs a moment. */
  const sendToMainWindow = (send: () => void) => {
    if (mainWindow?.webContents.isLoading()) mainWindow.webContents.once("did-finish-load", send);
    else send();
  };
  const presence = new Presence({
    runtime,
    statuses,
    toast: (notice) => broadcast("app:toast", notice),
    window: () => mainWindow,
    showWindow: () => {
      if (!mainWindow) createWindow();
      mainWindow!.show();
      mainWindow!.focus();
      return mainWindow!;
    },
    focusSession: (item) => sendToMainWindow(() => broadcast("app:focusSession", item)),
    focusCard: (item) => sendToMainWindow(() => broadcast("app:focusCard", item)),
    projectTitle: (id) => (id === DIRECTOR_PROJECT_ID ? "Director" : (registry.get(id)?.title ?? null)),
    card: (projectId, cardId) => (boards.status(projectId) ? (boards.open(projectId).doc?.cards[cardId] ?? null) : null),
    notifications: () => settings.notifications(),
  });
  // Cards started and finished, and every card finished, from the boards' changes.
  const boardNotices = new BoardNotices({
    settings: () => settings.notifications(),
    projectTitle: (id) => registry.get(id)?.title ?? null,
    notify: (notice) => presence.show(notice),
  });
  boards.onDoc((projectId, doc) => boardNotices.boardChanged(projectId, doc));
  forgetBoardNotices = (id) => boardNotices.forget(id);
  if (!smokeShot) {
    presence.start();
    startUpdateChecks((update) => broadcast("app:update", update));
  }

  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    if (!smokeShot && !presence.confirmQuit()) return event.preventDefault();
    quitting = true;
    runtime.shutdown();
    boards.closeAll();
    terminals.closeAll();
    // Landing's git commands and test runs stop too, with whatever they started; quit once they have.
    if (!children.count) return void children.stopAll();
    event.preventDefault();
    void children.stopAll().then(() => app.quit());
  });

  const menu = buildMenu(() => mainWindow, openSettings);
  onMainWindowClosed = () => menu.reset();
  handle("app:setMenuState", (patch) => menu.update(patch));
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || smokeShot) app.quit();
});
