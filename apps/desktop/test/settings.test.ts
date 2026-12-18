import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../src/main/db";
import { LIMITS } from "@kban/shared/types";
import { DEFAULT_PROJECT_SETTINGS, normalizeProjectSettings, normalizeUserName, normalizeWorkspace, SettingsStore } from "../src/main/settings";

function store() {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, added_at) VALUES ('p1', 'https://kban.test', 'P', '/repo', 0)").run();
  return { db, settings: new SettingsStore(db) };
}

test("new projects start in auto mode with 5 workers and no limits", () => {
  expect(store().settings.project("p1")).toEqual({
    permissionMode: "auto",
    maxWorkers: 5,
    sessionBudgetUsd: null,
    dailyBudgetUsd: null,
    pushAfterLanding: false,
    testCommand: "",
    model: null,
    effort: null,
    supervisorCompactTokens: 300_000,
  });
});

test("patches are merged, clamped and stored", () => {
  const { settings } = store();
  settings.setProject("p1", { permissionMode: "acceptEdits", sessionBudgetUsd: 2.555 });
  const next = settings.setProject("p1", { maxWorkers: 99, pushAfterLanding: true });
  expect(next).toEqual({ permissionMode: "acceptEdits", maxWorkers: 20, sessionBudgetUsd: 2.56, dailyBudgetUsd: null, pushAfterLanding: true, testCommand: "", model: null, effort: null, supervisorCompactTokens: 300_000 });
  expect(settings.project("p1")).toEqual(next);
  // A limit can be cleared again.
  expect(settings.setProject("p1", { sessionBudgetUsd: null }).sessionBudgetUsd).toBeNull();
});

test("bad values fall back to what was there", () => {
  const base = { ...DEFAULT_PROJECT_SETTINGS, permissionMode: "ask" as const, maxWorkers: 3 };
  expect(normalizeProjectSettings({ permissionMode: "yolo", maxWorkers: "lots", pushAfterLanding: "yes" }, base)).toEqual(base);
  expect(normalizeProjectSettings({ maxWorkers: 0 }).maxWorkers).toBe(1);
  expect(normalizeProjectSettings({ dailyBudgetUsd: -5 }).dailyBudgetUsd).toBeNull();
  expect(normalizeProjectSettings(null)).toEqual(DEFAULT_PROJECT_SETTINGS);
});

test("a corrupt stored value reads as the defaults", () => {
  const { db, settings } = store();
  db.prepare("UPDATE projects SET settings = 'not json'").run();
  expect(settings.project("p1")).toEqual(DEFAULT_PROJECT_SETTINGS);
});

test("a project's model and effort are stored, checked and clearable", () => {
  const { settings } = store();
  expect(settings.setProject("p1", { model: "claude-sonnet-5-5", effort: "xhigh" })).toMatchObject({ model: "claude-sonnet-5-5", effort: "xhigh" });
  expect(settings.setProject("p1", { maxWorkers: 2 })).toMatchObject({ model: "claude-sonnet-5-5", effort: "xhigh" });
  expect(settings.setProject("p1", { model: "rm -rf /", effort: "extreme" as never })).toMatchObject({ model: null, effort: null });
});

test("the supervisor's compaction point is kept in range, and can be turned off", () => {
  const { settings } = store();
  expect(settings.setProject("p1", { supervisorCompactTokens: 150_000.4 }).supervisorCompactTokens).toBe(150_000);
  expect(settings.setProject("p1", { supervisorCompactTokens: 5_000 }).supervisorCompactTokens).toBe(100_000);
  expect(settings.setProject("p1", { supervisorCompactTokens: 9_000_000 }).supervisorCompactTokens).toBe(1_000_000);
  expect(settings.setProject("p1", { supervisorCompactTokens: "lots" as never }).supervisorCompactTokens).toBe(1_000_000);
  expect(settings.setProject("p1", { supervisorCompactTokens: null }).supervisorCompactTokens).toBeNull();
  expect(settings.setProject("p1", { maxWorkers: 2 }).supervisorCompactTokens).toBeNull();
});

test("the app's default model and effort", () => {
  const { db, settings } = store();
  expect(settings.defaults()).toEqual({ model: null, effort: null });
  settings.setDefaults({ model: "claude-opus-5-5" });
  expect(settings.setDefaults({ effort: "low" })).toEqual({ model: "claude-opus-5-5", effort: "low" });
  expect(settings.defaults()).toEqual({ model: "claude-opus-5-5", effort: "low" });
  expect(settings.setDefaults({ model: null })).toEqual({ model: null, effort: "low" });
  db.prepare("UPDATE app_settings SET value = 'not json'").run();
  expect(settings.defaults()).toEqual({ model: null, effort: null });
});

test("upgrading forgets the API key the app used to keep", () => {
  const db = new Database(":memory:");
  migrate(db, 2);
  db.prepare("INSERT INTO secrets (name, sealed) VALUES ('anthropic_api_key', x'00'), ('other', x'00')").run();
  migrate(db);
  expect(db.prepare("SELECT name FROM secrets").all()).toEqual([{ name: "other" }]);
});

test("the dock icon's colour is stored, and anything but #rrggbb puts back the default", () => {
  const { settings } = store();
  expect(settings.iconColor()).toBeNull();
  expect(settings.setIconColor("#386DE6")).toBe("#386de6");
  expect(store().settings.iconColor()).toBeNull(); // a fresh database
  expect(settings.iconColor()).toBe("#386de6");
  expect(settings.setIconColor("red")).toBeNull();
  expect(settings.setIconColor("#e5484d")).toBe("#e5484d");
  expect(settings.setIconColor(null)).toBeNull();
  expect(settings.iconColor()).toBeNull();
});

test("the workspace starts empty, and remembers the project, overview and panes", () => {
  const { settings } = store();
  expect(settings.workspace()).toEqual({ projectId: null, overview: false, panes: null });
  settings.setWorkspace({ projectId: "p1" });
  settings.setWorkspace({ panes: { board: true, chat: false, terminal: true, code: false, github: false, commands: false } });
  expect(settings.workspace()).toEqual({ projectId: "p1", overview: false, panes: { board: true, chat: false, terminal: true, code: false, github: false, commands: false } });
  expect(settings.setWorkspace({ overview: true, projectId: null })).toEqual({ projectId: null, overview: true, panes: { board: true, chat: false, terminal: true, code: false, github: false, commands: false } });
});

test("a malformed workspace falls back to what was there", () => {
  const base = { projectId: "p1", overview: true, panes: { board: false, chat: true, terminal: false, code: false, github: false, commands: false } };
  expect(normalizeWorkspace({ projectId: 7, overview: "yes" }, base)).toEqual({ ...base, projectId: null });
  expect(normalizeWorkspace({}, base)).toEqual(base);
  // Hiding every pane shows the board again.
  expect(normalizeWorkspace({ panes: { board: false, chat: false, terminal: false, code: false, github: false, commands: false } }).panes).toEqual({ board: true, chat: false, terminal: false, code: false, github: false, commands: false });
  expect(normalizeWorkspace({ panes: "all" }, base).panes).toBeNull();
  // The code pane alone is enough; panes saved before it existed don't show it.
  expect(normalizeWorkspace({ panes: { code: true } }).panes).toEqual({ board: false, chat: false, terminal: false, code: true, github: false, commands: false });
  expect(normalizeWorkspace({ panes: { commands: true } }).panes).toMatchObject({ board: false, commands: true });
  expect(normalizeWorkspace({ panes: { github: true } }).panes).toEqual({ board: false, chat: false, terminal: false, code: false, github: true, commands: false });
  expect(normalizeWorkspace({ panes: { board: true, chat: true, terminal: false } }).panes).toEqual({ board: true, chat: true, terminal: false, code: false, github: false, commands: false });
});

test("an unreadable stored workspace is empty", () => {
  const { db, settings } = store();
  db.prepare("INSERT INTO app_settings (name, value) VALUES ('workspace', '{oops')").run();
  expect(settings.workspace()).toEqual({ projectId: null, overview: false, panes: null });
});

test("the comment name is one trimmed line, kept app-wide, and clears when emptied", () => {
  const { settings } = store();
  expect(settings.userName()).toBe("");
  expect(settings.setUserName("  Ryan\n Laurie ")).toBe("Ryan Laurie");
  expect(settings.userName()).toBe("Ryan Laurie");
  expect(settings.setUserName("x".repeat(500))).toHaveLength(LIMITS.assignee);
  expect(settings.setUserName(42)).toBe("");
  expect(settings.userName()).toBe("");
  expect(normalizeUserName("   ")).toBe("");
});

test("both agent CLIs start on; each can be turned off and on", () => {
  const { settings } = store();
  expect(settings.providers()).toEqual({ claude: true, codex: true });
  expect(settings.setProviders({ codex: false })).toEqual({ claude: true, codex: false });
  expect(settings.providers()).toEqual({ claude: true, codex: false });
  // Junk keeps what was there.
  expect(settings.setProviders({ claude: "no" } as never)).toEqual({ claude: true, codex: false });
});

test("notifications: an agent needing you is on, the board's events are off, until changed", () => {
  const { db, settings } = store();
  expect(settings.notifications()).toEqual({ question: true, cardStarted: false, cardFinished: false, allFinished: false });
  expect(settings.setNotifications({ allFinished: true, cardStarted: "yes" as never })).toEqual({ question: true, cardStarted: false, cardFinished: false, allFinished: true });
  expect(settings.setNotifications({ question: false })).toEqual({ question: false, cardStarted: false, cardFinished: false, allFinished: true });
  expect(new SettingsStore(db).notifications()).toEqual({ question: false, cardStarted: false, cardFinished: false, allFinished: true });
  db.prepare("UPDATE app_settings SET value = 'not json' WHERE name = 'notifications'").run();
  expect(settings.notifications()).toEqual({ question: true, cardStarted: false, cardFinished: false, allFinished: false });
});
