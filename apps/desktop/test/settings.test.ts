import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../src/main/db";
import { DEFAULT_PROJECT_SETTINGS, normalizeProjectSettings, SettingsStore } from "../src/main/settings";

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
  });
});

test("patches are merged, clamped and stored", () => {
  const { settings } = store();
  settings.setProject("p1", { permissionMode: "acceptEdits", sessionBudgetUsd: 2.555 });
  const next = settings.setProject("p1", { maxWorkers: 99, pushAfterLanding: true });
  expect(next).toEqual({ permissionMode: "acceptEdits", maxWorkers: 20, sessionBudgetUsd: 2.56, dailyBudgetUsd: null, pushAfterLanding: true, testCommand: "" });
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

test("upgrading forgets the API key the app used to keep", () => {
  const db = new Database(":memory:");
  migrate(db, 2);
  db.prepare("INSERT INTO secrets (name, sealed) VALUES ('anthropic_api_key', x'00'), ('other', x'00')").run();
  migrate(db);
  expect(db.prepare("SELECT name FROM secrets").all()).toEqual([{ name: "other" }]);
});
