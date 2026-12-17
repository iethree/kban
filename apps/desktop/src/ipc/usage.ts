/**
 * How much of Claude the agents are using: a session's context window, and the claude.ai plan's
 * 5-hour and weekly limits. Shared by the main process (which reads the plan's limits from Claude
 * Code) and the window (which reads a session's context from its messages). Pure, so it's tested
 * without either.
 */

/** One of the plan's limit windows. */
export interface LimitWindow {
  /** Share of the window used, 0-100. */
  percent: number;
  /** When the window resets, in ms since the epoch; null when unknown. */
  resetsAt: number | null;
}

export interface PlanUsage {
  /** False when Claude Code signs in with an API key or a cloud provider: plan limits don't apply. */
  available: boolean;
  fiveHour: LimitWindow | null;
  weekly: LimitWindow | null;
  /** When this was read, in ms since the epoch. */
  updatedAt: number;
}

/** A session's context window: tokens in the last request, of the model's window. */
export interface ContextUsage {
  used: number;
  /** The model's context window; null until a turn has finished in this app and reported it. */
  max: number | null;
  model: string | null;
}

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => !!v && typeof v === "object";
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const clampPercent = (p: number) => Math.max(0, Math.min(100, p));

function windowFromUsage(raw: unknown): LimitWindow | null {
  if (!isObject(raw)) return null;
  const percent = num(raw.utilization_precise) ?? num(raw.utilization);
  if (percent === null) return null;
  const resets = typeof raw.resets_at === "string" ? Date.parse(raw.resets_at) : NaN;
  return { percent: clampPercent(percent), resetsAt: Number.isNaN(resets) ? null : resets };
}

/** The plan's limits from Claude Code's /usage data (`Query.usage_EXPERIMENTAL…`), or null if it isn't that shape. */
export function planFromUsageResponse(raw: unknown, now: number): PlanUsage | null {
  if (!isObject(raw) || typeof raw.rate_limits_available !== "boolean") return null;
  const limits = isObject(raw.rate_limits) ? raw.rate_limits : null;
  return {
    available: raw.rate_limits_available,
    fiveHour: windowFromUsage(limits?.five_hour),
    weekly: windowFromUsage(limits?.seven_day),
    updatedAt: now,
  };
}

/**
 * A `rate_limit_event`'s info over what was known: the window it names gets its utilization (a
 * 0-1 share in these events) and reset time (seconds since the epoch). Other windows are kept.
 */
export function applyRateLimitInfo(plan: PlanUsage | null, info: unknown, now: number): PlanUsage | null {
  if (!isObject(info)) return plan;
  const key = info.rateLimitType === "five_hour" ? "fiveHour" : info.rateLimitType === "seven_day" ? "weekly" : null;
  const share = num(info.utilization);
  if (!key || share === null) return plan;
  const resetsAt = num(info.resetsAt);
  const window: LimitWindow = { percent: clampPercent(share * 100), resetsAt: resetsAt === null ? null : resetsAt * 1000 };
  return { available: true, fiveHour: null, weekly: null, ...plan, [key]: window, updatedAt: now };
}

/** Loose shapes of the SDK messages `applyContext` reads. */
type ContextMessage = {
  type?: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  message?: { model?: string; usage?: Raw };
  modelUsage?: Record<string, { contextWindow?: number; inputTokens?: number; cacheReadInputTokens?: number }>;
  compact_metadata?: { post_tokens?: number };
};

/**
 * Adds one of a session's messages (saved or live) to what's known of its context: each request's
 * input and output tokens are what the context holds, the turn's result says how big the window is,
 * and a compaction shrinks it. Subagents' messages have their own context, so they're skipped.
 */
export function applyContext(context: ContextUsage | null, raw: unknown): ContextUsage | null {
  if (!isObject(raw)) return context;
  const m = raw as ContextMessage;
  if (m.parent_tool_use_id) return context;

  if (m.type === "assistant" && isObject(m.message?.usage)) {
    const u = m.message.usage;
    const used = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((sum, k) => sum + (num(u[k]) ?? 0), 0);
    if (!used) return context;
    const model = typeof m.message.model === "string" && m.message.model !== "<synthetic>" ? m.message.model : (context?.model ?? null);
    return { used, max: model === context?.model ? (context?.max ?? null) : null, model };
  }

  if (m.type === "result" && isObject(m.modelUsage) && context) {
    // The session's own model; its subagents may have run others.
    const entries = Object.entries(m.modelUsage);
    const own =
      (context.model && m.modelUsage[context.model]) ||
      entries.map(([, u]) => u).sort((a, b) => (num(b.inputTokens) ?? 0) + (num(b.cacheReadInputTokens) ?? 0) - (num(a.inputTokens) ?? 0) - (num(a.cacheReadInputTokens) ?? 0))[0];
    const max = num(own?.contextWindow);
    return max ? { ...context, max } : context;
  }

  if (m.type === "system" && m.subtype === "compact_boundary" && context) {
    const after = num(m.compact_metadata?.post_tokens);
    return after !== null ? { ...context, used: after } : context;
  }

  return context;
}

/** 0-100, or null when the window isn't known. */
export function contextPercent(context: ContextUsage | null): number | null {
  if (!context?.max) return null;
  return clampPercent((context.used / context.max) * 100);
}

/** 1234 → "1.2k", 200000 → "200k", 1000000 → "1M". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** "Resets in 2h 13m" within a day, else "Resets Tue 9:00 AM". */
export function formatReset(resetsAt: number | null, now: number, locale?: string): string | null {
  if (resetsAt === null) return null;
  const ms = resetsAt - now;
  if (ms <= 0) return "Resets now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `Resets in ${minutes}m`;
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `Resets in ${h}h${m ? ` ${m}m` : ""}`;
  }
  const when = new Date(resetsAt).toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" });
  return `Resets ${when}`;
}

/** How full a meter reads: quiet, getting there, or nearly out. */
export function usageLevel(percent: number | null): "normal" | "warning" | "critical" {
  if (percent === null || percent < 80) return "normal";
  return percent < 95 ? "warning" : "critical";
}

/** The most used window across all available plans, or null when none is known. */
export function planHeadline(...plans: (PlanUsage | null)[]): number | null {
  const percents = plans
    .flatMap((plan) => (plan?.available ? [plan.fiveHour?.percent, plan.weekly?.percent] : []))
    .filter((p): p is number => typeof p === "number");
  return percents.length ? Math.max(...percents) : null;
}

// ---------------------------------------------------------------------------------------------
// Codex's plan limits

/** Windows this long or shorter are Codex's 5-hour limit; longer ones its weekly limit. */
const SHORT_WINDOW_MINS = 24 * 60;

/** One of Codex's `RateLimitWindow`s: `usedPercent` is 0-100, `resetsAt` in seconds since the epoch. */
function windowFromCodex(raw: unknown): LimitWindow | null {
  if (!isObject(raw)) return null;
  const percent = num(raw.usedPercent);
  if (percent === null) return null;
  const resetsAt = num(raw.resetsAt);
  return { percent: clampPercent(percent), resetsAt: resetsAt === null ? null : resetsAt * 1000 };
}

/**
 * A Codex `RateLimitSnapshot`'s windows as the 5-hour and weekly limits. Codex doesn't keep them in
 * fixed slots (a plan with only a weekly limit reports it as `primary`), so each goes by its length,
 * and by its slot only when Codex doesn't say how long it is. Windows it leaves out stay undefined.
 */
function codexWindows(snapshot: Raw): { fiveHour?: LimitWindow; weekly?: LimitWindow } {
  const found: { fiveHour?: LimitWindow; weekly?: LimitWindow } = {};
  for (const [slot, fallback] of [["primary", "fiveHour"], ["secondary", "weekly"]] as const) {
    const raw = snapshot[slot];
    const window = windowFromCodex(raw);
    if (!window) continue;
    const mins = num((raw as Raw).windowDurationMins);
    const key = mins === null ? fallback : mins <= SHORT_WINDOW_MINS ? "fiveHour" : "weekly";
    found[key] ??= window;
  }
  return found;
}

/** The snapshot of Codex's own limit (`codex`) in an `account/rateLimits/read` answer. */
function codexSnapshot(raw: Raw): Raw | null {
  const byId = isObject(raw.rateLimitsByLimitId) ? raw.rateLimitsByLimitId : null;
  if (byId && isObject(byId.codex)) return byId.codex;
  return isObject(raw.rateLimits) ? raw.rateLimits : null;
}

/**
 * Codex's plan limits from the app server's `account/rateLimits/read` answer, or null if it isn't
 * that shape. Unavailable when Codex reports neither window (an API key, or a plan without limits).
 */
export function codexPlanFromRateLimits(raw: unknown, now: number): PlanUsage | null {
  if (!isObject(raw)) return null;
  const snapshot = codexSnapshot(raw);
  if (!snapshot) return null;
  const { fiveHour = null, weekly = null } = codexWindows(snapshot);
  return { available: !!(fiveHour || weekly), fiveHour, weekly, updatedAt: now };
}

/**
 * An `account/rateLimits/updated` notification over what was known. These are sparse: windows it
 * reports replace the known ones, and the rest are kept. Another limit's update (a model's own
 * bucket) is ignored.
 */
export function applyCodexRateLimits(plan: PlanUsage | null, update: unknown, now: number): PlanUsage | null {
  if (!isObject(update) || !isObject(update.rateLimits)) return plan;
  const snapshot = update.rateLimits;
  if (snapshot.limitId != null && snapshot.limitId !== "codex") return plan;
  const found = codexWindows(snapshot);
  if (!found.fiveHour && !found.weekly) return plan;
  return { fiveHour: null, weekly: null, ...plan, ...found, available: true, updatedAt: now };
}
