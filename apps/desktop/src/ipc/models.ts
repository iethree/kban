/**
 * Models and reasoning effort for agents, shared by the main process and the window. A choice is
 * made at three levels: the app's default, a project's, and one agent session's. At each level
 * null means "use the level above"; at the top, null leaves it to the agent's CLI.
 *
 * Agents run one of two CLIs installed on this Mac: Claude Code or Codex. A Codex model's id is
 * stored as "codex:<its id>", so a choice says which CLI runs it; every other id is Claude Code's.
 */

/** The agent CLIs the app can run. */
export type Provider = "claude" | "codex";

export const PROVIDERS: readonly { id: Provider; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
];

export const providerLabel = (id: Provider) => PROVIDERS.find((p) => p.id === id)?.label ?? id;

/** Which agent CLIs the user has turned on in Settings. */
export type Providers = Record<Provider, boolean>;

export const DEFAULT_PROVIDERS: Providers = { claude: true, codex: true };

export function normalizeProviders(raw: unknown, base: Providers = DEFAULT_PROVIDERS): Providers {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    claude: typeof r.claude === "boolean" ? r.claude : base.claude,
    codex: typeof r.codex === "boolean" ? r.codex : base.codex,
  };
}

export const CODEX_PREFIX = "codex:";

/** The CLI that runs a model; null for no model (each CLI's own default). */
export function providerOf(model: string | null | undefined): Provider | null {
  if (!model) return null;
  return model.startsWith(CODEX_PREFIX) ? "codex" : "claude";
}

/** A model id as its CLI knows it: a Codex model without its "codex:" prefix. */
export const cliModel = (model: string) => (model.startsWith(CODEX_PREFIX) ? model.slice(CODEX_PREFIX.length) : model);

/** A Codex model id as the app stores it. */
export const codexModel = (id: string) => `${CODEX_PREFIX}${id}`;

/** A model the pickers offer. */
export interface ModelOption {
  id: string;
  label: string;
  provider: Provider;
}

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelChoice {
  model: string | null;
  effort: EffortLevel | null;
}

export const NO_CHOICE: ModelChoice = { model: null, effort: null };

/**
 * Claude Code's models when it can't be asked for its own (see `claudeModelOptions`): not installed,
 * or the call failed. Codex's come from the Codex CLI itself (its model list), with no fallback.
 */
export const MODELS: readonly ModelOption[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2", provider: "claude" },
  { id: "claude-opus-5-5", label: "Opus 5.5", provider: "claude" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", provider: "claude" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", provider: "claude" },
];

export const EFFORT_LEVELS: readonly { id: EffortLevel; label: string }[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

/**
 * A readable name for a Claude model's full id, e.g. "claude-opus-4-6" → "Opus 4.6" and
 * "claude-sonnet-5-5[1m]" → "Sonnet 5.5 (1M context)"; null for an id that isn't shaped like one.
 */
export function claudeModelName(id: string): string | null {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id);
  if (!m) return null;
  const [, family, major, minor, longContext] = m;
  const name = `${family![0]!.toUpperCase()}${family!.slice(1).toLowerCase()} ${major}${minor ? `.${minor}` : ""}`;
  return longContext ? `${name} (1M context)` : name;
}

/** A model's name in the pickers, from `known` (e.g. Codex's own list too); else read from its id, or the id as its CLI knows it. */
export const modelLabel = (id: string, known: readonly ModelOption[] = MODELS) =>
  known.find((m) => m.id === id)?.label ?? MODELS.find((m) => m.id === id)?.label ?? claudeModelName(id) ?? cliModel(id);
export const effortLabel = (id: EffortLevel) => EFFORT_LEVELS.find((e) => e.id === id)?.label ?? id;

/** A model id from storage or the window: a known model, or another id Claude Code (or Codex, after "codex:") may know. */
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

/**
 * What a session of `provider` runs with: like `resolveChoice`, but a level's model counts only if
 * that CLI runs it (a Codex session ignores a Claude model chosen above it, and the other way round).
 */
export function resolveChoiceFor(provider: Provider, ...levels: ModelChoice[]): ModelChoice {
  return {
    model: levels.find((l) => l.model && providerOf(l.model) === provider)?.model ?? null,
    effort: levels.find((l) => l.effort)?.effort ?? null,
  };
}

/**
 * The CLI a new session runs: its model's, else Claude Code if it's turned on, else Codex. Null when
 * the model's CLI is turned off, or both are.
 */
export function providerFor(model: string | null, enabled: Providers): Provider | null {
  const provider = providerOf(model) ?? (enabled.claude ? "claude" : enabled.codex ? "codex" : null);
  return provider && enabled[provider] ? provider : null;
}

/** The models the pickers offer: Claude Code's (by default the fallback list) and Codex's, each only while its CLI is on. */
export function availableModels(providers: Providers, codexModels: readonly ModelOption[], claudeModels: readonly ModelOption[] = MODELS): ModelOption[] {
  return [...(providers.claude ? claudeModels : []), ...(providers.codex ? codexModels : [])];
}

/** A model as Claude Code reports it (the Agent SDK's `ModelInfo`, from `supportedModels()`), as far as the app reads it. */
export interface ClaudeModelInfo {
  /** What Claude Code is given to pick it: an alias ("default", "opus", "opus[1m]") or a full id. */
  value: string;
  /** The full id an alias stands for; absent from older Claude Codes. */
  resolvedModel?: string;
  displayName: string;
  description?: string;
  /** An older model Claude Code lists only under "more". */
  overflow?: boolean;
}

/** An id that's only an alias ("opus", "default", "opus[1m]"), not a full model id. */
const isAlias = (id: string) => /^[a-z]+(\[[^\]]*\])?$/i.test(id);

/**
 * The models the pickers offer from Claude Code's list (`supportedModels()`): each by its full id,
 * once, labelled with Claude Code's own name for it. Aliases are left out ("Default" in the pickers
 * already leaves the model to Claude Code), as are older models Claude Code lists only under "more".
 * The "default" row counts only when it stands for a model no other row names.
 */
export function claudeModelOptions(infos: readonly unknown[]): ModelOption[] {
  const rows = infos.filter((i): i is ClaudeModelInfo => !!i && typeof i === "object" && typeof (i as ClaudeModelInfo).value === "string");
  const ordered = [...rows.filter((r) => r.value !== "default"), ...rows.filter((r) => r.value === "default")];
  const models: ModelOption[] = [];
  for (const row of ordered) {
    if (row.overflow) continue;
    const id = normalizeModel(row.resolvedModel) ?? normalizeModel(row.value);
    if (!id || isAlias(id) || id.startsWith(CODEX_PREFIX) || models.some((m) => m.id === id)) continue;
    // The "default" row is called "Default (recommended)"; its description starts with the model's name.
    const named = row.value === "default" ? row.description?.split("·")[0]?.trim() : row.displayName?.trim();
    models.push({ id, label: named || claudeModelName(id) || id, provider: "claude" });
  }
  return models;
}

/**
 * The models a picker lists: those offered (see `availableModels`), only `provider`'s if given, and
 * the current pick even if it isn't offered any more (a CLI turned off, a model Codex dropped).
 */
export function pickerModels(offered: readonly ModelOption[], current: string | null, provider?: Provider): ModelOption[] {
  const shown = provider ? offered.filter((m) => m.provider === provider) : [...offered];
  if (current && !shown.some((m) => m.id === current)) shown.push({ id: current, label: modelLabel(current, offered), provider: providerOf(current) ?? "claude" });
  return shown;
}
