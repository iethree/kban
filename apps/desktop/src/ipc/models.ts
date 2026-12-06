/**
 * Models and reasoning effort for agents, shared by the main process and the window. A choice is
 * made at three levels: the app's default, a project's, and one agent session's. At each level
 * null means "use the level above"; at the top, null leaves it to Claude Code.
 */

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelChoice {
  model: string | null;
  effort: EffortLevel | null;
}

export const NO_CHOICE: ModelChoice = { model: null, effort: null };

export const MODELS: readonly { id: string; label: string }[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
];

export const EFFORT_LEVELS: readonly { id: EffortLevel; label: string }[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

export const modelLabel = (id: string) => MODELS.find((m) => m.id === id)?.label ?? id;
export const effortLabel = (id: EffortLevel) => EFFORT_LEVELS.find((e) => e.id === id)?.label ?? id;

/** A model id from storage or the window: a known model, or another id Claude Code may know. */
export function normalizeModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && id.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._:\-[\]]*$/.test(id) ? id : null;
}

export function normalizeEffort(value: unknown): EffortLevel | null {
  return EFFORT_LEVELS.some((e) => e.id === value) ? (value as EffortLevel) : null;
}

/** A partial choice from storage or the window, merged over `base`. */
export function normalizeChoice(raw: unknown, base: ModelChoice = NO_CHOICE): ModelChoice {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    model: "model" in r ? normalizeModel(r.model) : base.model,
    effort: "effort" in r ? normalizeEffort(r.effort) : base.effort,
  };
}

/** What a session runs with: the first level, most specific first, that chose something. */
export function resolveChoice(...levels: ModelChoice[]): ModelChoice {
  return {
    model: levels.find((l) => l.model)?.model ?? null,
    effort: levels.find((l) => l.effort)?.effort ?? null,
  };
}
