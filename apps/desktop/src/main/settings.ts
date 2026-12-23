import { isColor } from "@kban/shared/colors";
import { LIMITS } from "@kban/shared/types";
import { DIRECTOR_PROJECT_ID, type NotificationSettings, type PermissionMode, type ProjectSettings, type Workspace, type WorkspacePanes } from "../ipc/contract";
import { DEFAULT_PROVIDERS, NO_CHOICE, normalizeChoice, normalizeEffort, normalizeModel, normalizeProviders, type ModelChoice, type Providers } from "../ipc/models";
import type { SqlDatabase } from "./db";

export const PERMISSION_MODES: readonly PermissionMode[] = ["auto", "ask", "acceptEdits", "fullAuto"];
export const MAX_WORKERS_LIMIT = 20;
/** The range for `supervisorCompactTokens`. Claude Code compacts no smaller than 100k. */
export const COMPACT_TOKENS_MIN = 100_000;
export const COMPACT_TOKENS_MAX = 1_000_000;

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  permissionMode: "auto",
  maxWorkers: 5,
  sessionBudgetUsd: null,
  dailyBudgetUsd: null,
  pushAfterLanding: false,
  testCommand: "",
  model: null,
  effort: null,
  supervisorCompactTokens: 300_000,
};

const money = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(Math.min(value, 100_000) * 100) / 100 : null;

/** null turns it off; a number is kept in range; anything else keeps `base`. */
const compactTokens = (value: unknown, base: number | null): number | null =>
  value === null
    ? null
    : typeof value === "number" && Number.isFinite(value)
      ? Math.max(COMPACT_TOKENS_MIN, Math.min(COMPACT_TOKENS_MAX, Math.round(value)))
      : base;

/** Settings from storage or the window, with anything missing or out of range replaced by its default. */
export function normalizeProjectSettings(raw: unknown, base: ProjectSettings = DEFAULT_PROJECT_SETTINGS): ProjectSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    permissionMode: PERMISSION_MODES.includes(r.permissionMode as PermissionMode) ? (r.permissionMode as PermissionMode) : base.permissionMode,
    maxWorkers:
      typeof r.maxWorkers === "number" && Number.isFinite(r.maxWorkers)
        ? Math.max(1, Math.min(MAX_WORKERS_LIMIT, Math.round(r.maxWorkers)))
        : base.maxWorkers,
    sessionBudgetUsd: "sessionBudgetUsd" in r ? money(r.sessionBudgetUsd) : base.sessionBudgetUsd,
    dailyBudgetUsd: "dailyBudgetUsd" in r ? money(r.dailyBudgetUsd) : base.dailyBudgetUsd,
    pushAfterLanding: typeof r.pushAfterLanding === "boolean" ? r.pushAfterLanding : base.pushAfterLanding,
    testCommand: typeof r.testCommand === "string" ? r.testCommand.trim().slice(0, 500) : base.testCommand,
    model: "model" in r ? normalizeModel(r.model) : base.model,
    effort: "effort" in r ? normalizeEffort(r.effort) : base.effort,
    supervisorCompactTokens: "supervisorCompactTokens" in r ? compactTokens(r.supervisorCompactTokens, base.supervisorCompactTokens) : base.supervisorCompactTokens,
  };
}

/** A name to sign comments with: one trimmed line, no longer than the board accepts. */
export function normalizeUserName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, LIMITS.assignee).trim() : "";
}

/**
 * The app already notified when an agent needed the user before these settings existed, so that
 * stays on; the board's events are new, and off until the user turns them on.
 */
export const DEFAULT_NOTIFICATIONS: NotificationSettings = { question: true, cardStarted: false, cardFinished: false, allFinished: false };

/** Notification settings from storage or the window: anything missing or not a boolean keeps `base`. */
export function normalizeNotifications(raw: unknown, base: NotificationSettings = DEFAULT_NOTIFICATIONS): NotificationSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (key: keyof NotificationSettings) => (typeof r[key] === "boolean" ? (r[key] as boolean) : base[key]);
  return { question: pick("question"), cardStarted: pick("cardStarted"), cardFinished: pick("cardFinished"), allFinished: pick("allFinished") };
}

export const EMPTY_WORKSPACE: Workspace = { projectId: null, overview: false, panes: null };

function normalizePanes(raw: unknown): WorkspacePanes | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const panes = { board: r.board === true, chat: r.chat === true, terminal: r.terminal === true, code: r.code === true, github: r.github === true, commands: r.commands === true };
  // A project is never blank: with nothing else shown, show the board.
  return Object.values(panes).some(Boolean) ? panes : { ...panes, board: true };
}

/** A workspace from storage or the window, with anything missing or malformed taken from `base`. */
export function normalizeWorkspace(raw: unknown, base: Workspace = EMPTY_WORKSPACE): Workspace {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    projectId: "projectId" in r ? (typeof r.projectId === "string" && r.projectId ? r.projectId : null) : base.projectId,
    overview: typeof r.overview === "boolean" ? r.overview : base.overview,
    panes: "panes" in r ? normalizePanes(r.panes) : base.panes,
  };
}

/**
 * Per-project settings, stored with each project, and the app's defaults for agents. The Director
 * isn't a project, so its settings (permission mode, model, spending limits) are kept with the app's.
 */
export class SettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  project(id: string): ProjectSettings {
    const row = (
      id === DIRECTOR_PROJECT_ID
        ? this.db.prepare("SELECT value AS settings FROM app_settings WHERE name = 'director_settings'").get()
        : this.db.prepare("SELECT settings FROM projects WHERE id = ?").get(id)
    ) as { settings: string } | undefined;
    let stored: unknown = {};
    try {
      stored = JSON.parse(row?.settings ?? "{}");
    } catch {}
    return normalizeProjectSettings(stored);
  }

  /** Applies the fields in `patch` and returns the result. */
  setProject(id: string, patch: Partial<ProjectSettings>): ProjectSettings {
    const next = normalizeProjectSettings(patch, this.project(id));
    if (id === DIRECTOR_PROJECT_ID) {
      this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('director_settings', ?)").run(JSON.stringify(next));
    } else this.db.prepare("UPDATE projects SET settings = ? WHERE id = ?").run(JSON.stringify(next), id);
    return next;
  }

  /** The model and effort agents use unless their project or session picks one. */
  defaults(): ModelChoice {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'agent_defaults'").get() as { value: string } | undefined;
    try {
      return normalizeChoice(JSON.parse(row?.value ?? "{}"));
    } catch {
      return NO_CHOICE;
    }
  }

  setDefaults(patch: Partial<ModelChoice>): ModelChoice {
    const next = normalizeChoice(patch, this.defaults());
    this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('agent_defaults', ?)").run(JSON.stringify(next));
    return next;
  }

  /** Which agent CLIs (Claude Code, Codex) agents may run. */
  providers(): Providers {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'providers'").get() as { value: string } | undefined;
    try {
      return normalizeProviders(JSON.parse(row?.value ?? "{}"));
    } catch {
      return DEFAULT_PROVIDERS;
    }
  }

  /** Turns agent CLIs on or off; returns the result. */
  setProviders(patch: Partial<Providers>): Providers {
    const next = normalizeProviders(patch, this.providers());
    this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('providers', ?)").run(JSON.stringify(next));
    return next;
  }

  /** The dock icon's colour as #rrggbb; null for the app's own ink. */
  iconColor(): string | null {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'icon_color'").get() as { value: string } | undefined;
    return isColor(row?.value) ? row.value.toLowerCase() : null;
  }

  /** Stores the dock icon's colour; null, or anything that isn't #rrggbb, goes back to the app's ink. */
  setIconColor(color: string | null): string | null {
    if (isColor(color)) this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('icon_color', ?)").run(color.toLowerCase());
    else this.db.prepare("DELETE FROM app_settings WHERE name = 'icon_color'").run();
    return this.iconColor();
  }

  /** The name the user signs comments with, in every project; "" when it isn't set. */
  userName(): string {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'user_name'").get() as { value: string } | undefined;
    return normalizeUserName(row?.value);
  }

  /** Stores the name, trimmed and cut to a comment author's length; an empty name clears it. */
  setUserName(name: unknown): string {
    const next = normalizeUserName(name);
    if (next) this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('user_name', ?)").run(next);
    else this.db.prepare("DELETE FROM app_settings WHERE name = 'user_name'").run();
    return next;
  }

  /** Which events show a macOS notification. */
  notifications(): NotificationSettings {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'notifications'").get() as { value: string } | undefined;
    try {
      return normalizeNotifications(JSON.parse(row?.value ?? "{}"));
    } catch {
      return DEFAULT_NOTIFICATIONS;
    }
  }

  /** Applies the fields in `patch` and returns the result. */
  setNotifications(patch: Partial<NotificationSettings>): NotificationSettings {
    const next = normalizeNotifications(patch, this.notifications());
    this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('notifications', ?)").run(JSON.stringify(next));
    return next;
  }

  /** What the main window had open when the app last ran. */
  workspace(): Workspace {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE name = 'workspace'").get() as { value: string } | undefined;
    try {
      return normalizeWorkspace(JSON.parse(row?.value ?? "{}"));
    } catch {
      return EMPTY_WORKSPACE;
    }
  }

  /** Applies the fields in `patch` and returns the result. */
  setWorkspace(patch: Partial<Workspace>): Workspace {
    const next = normalizeWorkspace(patch, this.workspace());
    this.db.prepare("INSERT OR REPLACE INTO app_settings (name, value) VALUES ('workspace', ?)").run(JSON.stringify(next));
    return next;
  }
}
