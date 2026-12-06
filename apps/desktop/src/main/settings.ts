import type { AppSettingsView, PermissionMode, ProjectSettings } from "../ipc/contract";
import type { SqlDatabase } from "./db";
import type { Sealer } from "./registry";

export const PERMISSION_MODES: readonly PermissionMode[] = ["auto", "ask", "acceptEdits", "fullAuto"];
export const MAX_WORKERS_LIMIT = 20;

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  permissionMode: "auto",
  maxWorkers: 5,
  sessionBudgetUsd: null,
  dailyBudgetUsd: null,
  pushAfterLanding: false,
  testCommand: "",
};

const money = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(Math.min(value, 100_000) * 100) / 100 : null;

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
  };
}

const API_KEY = "anthropic_api_key";
const API_KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,}$/;

export function apiKeyFormatProblem(key: string): string | null {
  return API_KEY_RE.test(key.trim()) ? null : "That doesn't look like an Anthropic API key. Keys start with sk-ant-.";
}

/** Per-project settings, and app-wide ones such as the Anthropic API key (sealed, like board keys). */
export class SettingsStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly sealer: Sealer,
  ) {}

  project(id: string): ProjectSettings {
    const row = this.db.prepare("SELECT settings FROM projects WHERE id = ?").get(id) as { settings: string } | undefined;
    let stored: unknown = {};
    try {
      stored = JSON.parse(row?.settings ?? "{}");
    } catch {}
    return normalizeProjectSettings(stored);
  }

  /** Applies the fields in `patch` and returns the result. */
  setProject(id: string, patch: Partial<ProjectSettings>): ProjectSettings {
    const next = normalizeProjectSettings(patch, this.project(id));
    this.db.prepare("UPDATE projects SET settings = ? WHERE id = ?").run(JSON.stringify(next), id);
    return next;
  }

  apiKey(): string | null {
    const row = this.db.prepare("SELECT sealed FROM secrets WHERE name = ?").get(API_KEY) as { sealed: Uint8Array } | undefined;
    return row ? this.sealer.open(row.sealed) : null;
  }

  /** Stores the key, or forgets it with null. Throws if it doesn't look like an Anthropic API key. */
  setApiKey(key: string | null) {
    if (key === null) {
      this.db.prepare("DELETE FROM secrets WHERE name = ?").run(API_KEY);
      return;
    }
    const problem = apiKeyFormatProblem(key);
    if (problem) throw new Error(problem);
    const trimmed = key.trim();
    this.db
      .prepare("INSERT INTO secrets (name, sealed) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET sealed = excluded.sealed")
      .run(API_KEY, this.sealer.seal(trimmed));
  }

  /** What the window may know about sign-in: never the key itself. */
  appView(): AppSettingsView {
    const key = this.apiKey();
    return { auth: key ? { kind: "apiKey", hint: `${key.slice(0, 10)}…${key.slice(-4)}` } : { kind: "none" } };
  }
}

/** Asks Anthropic whether the key works, so a typo shows up in settings rather than on a card. */
export async function checkApiKey(key: string): Promise<string | null> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    });
    if (res.ok) return null;
    if (res.status === 401) return "Anthropic didn't accept that key.";
    if (res.status === 403) return "That key isn't allowed to use the API.";
    return `Anthropic answered with HTTP ${res.status}. Try again later.`;
  } catch {
    // Offline: keep the key; it will be checked when an agent starts.
    return null;
  }
}
