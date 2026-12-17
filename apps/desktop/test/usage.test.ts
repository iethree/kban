import { expect, test } from "bun:test";
import {
  applyCodexRateLimits,
  applyContext,
  applyRateLimitInfo,
  codexPlanFromRateLimits,
  contextPercent,
  formatReset,
  formatTokens,
  planFromUsageResponse,
  planHeadline,
  usageLevel,
  type ContextUsage,
} from "../src/ipc/usage";

const assistant = (usage: Record<string, number>, model = "claude-opus-5-5", extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  message: { model, usage },
  parent_tool_use_id: null,
  ...extra,
});

test("context is the last request's tokens, of the window the turn's result reports", () => {
  let ctx: ContextUsage | null = null;
  ctx = applyContext(ctx, { type: "user", message: { content: "hi" } });
  expect(ctx).toBeNull();
  ctx = applyContext(ctx, assistant({ input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 15000, output_tokens: 200 }));
  expect(ctx).toEqual({ used: 20210, max: null, model: "claude-opus-5-5" });
  expect(contextPercent(ctx)).toBeNull();
  ctx = applyContext(ctx, {
    type: "result",
    modelUsage: {
      "claude-haiku-5-5": { contextWindow: 1_000_000, inputTokens: 50, cacheReadInputTokens: 0 },
      "claude-opus-5-5": { contextWindow: 200_000, inputTokens: 900, cacheReadInputTokens: 40000 },
    },
  });
  expect(ctx).toEqual({ used: 20210, max: 200_000, model: "claude-opus-5-5" });
  expect(contextPercent(ctx)).toBeCloseTo(10.105);

  // The next request carries the whole conversation; the window stays known.
  ctx = applyContext(ctx, assistant({ input_tokens: 2, cache_read_input_tokens: 30000, output_tokens: 100 }));
  expect(ctx).toEqual({ used: 30102, max: 200_000, model: "claude-opus-5-5" });
});

test("subagents' messages don't count, and a compaction shrinks the context", () => {
  let ctx: ContextUsage | null = applyContext(null, assistant({ input_tokens: 100000 }));
  ctx = applyContext(ctx, assistant({ input_tokens: 5 }, "claude-haiku-5-5", { parent_tool_use_id: "t1" }));
  expect(ctx?.used).toBe(100000);
  ctx = applyContext(ctx, { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 100000, post_tokens: 8000 } });
  expect(ctx?.used).toBe(8000);
});

test("a switch of model forgets the old window; synthetic messages keep the model", () => {
  let ctx: ContextUsage | null = { used: 100, max: 200_000, model: "claude-opus-5-5" };
  ctx = applyContext(ctx, assistant({ input_tokens: 0, output_tokens: 0 }, "<synthetic>"));
  expect(ctx).toEqual({ used: 100, max: 200_000, model: "claude-opus-5-5" });
  ctx = applyContext(ctx, assistant({ input_tokens: 300 }, "claude-fable-5-2"));
  expect(ctx).toEqual({ used: 300, max: null, model: "claude-fable-5-2" });
});

test("the plan's limits from Claude Code's /usage data", () => {
  const now = 1_000;
  expect(planFromUsageResponse(null, now)).toBeNull();
  expect(planFromUsageResponse({ rate_limits_available: false, rate_limits: null }, now)).toEqual({ available: false, fiveHour: null, weekly: null, updatedAt: now });
  expect(
    planFromUsageResponse(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, utilization_precise: 41.6, resets_at: "2026-12-06T20:00:00Z" },
          seven_day: { utilization: 130, resets_at: null },
        },
      },
      now,
    ),
  ).toEqual({
    available: true,
    fiveHour: { percent: 41.6, resetsAt: Date.parse("2026-12-06T20:00:00Z") },
    weekly: { percent: 100, resetsAt: null },
    updatedAt: now,
  });
});

test("rate limit events update the window they name", () => {
  const plan = applyRateLimitInfo(null, { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.81, resetsAt: 1_800_000_000 }, 5);
  expect(plan).toEqual({ available: true, fiveHour: null, weekly: { percent: 81, resetsAt: 1_800_000_000_000 }, updatedAt: 5 });
  const next = applyRateLimitInfo(plan, { status: "allowed", rateLimitType: "five_hour", utilization: 0.1 }, 6);
  expect(next).toEqual({ available: true, fiveHour: { percent: 10, resetsAt: null }, weekly: { percent: 81, resetsAt: 1_800_000_000_000 }, updatedAt: 6 });
  // Nothing to go on: unchanged.
  expect(applyRateLimitInfo(next, { status: "allowed", rateLimitType: "overage", utilization: 0.5 }, 7)).toBe(next);
  expect(applyRateLimitInfo(next, { status: "allowed" }, 7)).toBe(next);
});

test("formatting", () => {
  expect(formatTokens(950)).toBe("950");
  expect(formatTokens(1234)).toBe("1.2k");
  expect(formatTokens(38_400)).toBe("38k");
  expect(formatTokens(200_000)).toBe("200k");
  expect(formatTokens(1_000_000)).toBe("1M");
  expect(formatTokens(1_500_000)).toBe("1.5M");

  const now = Date.parse("2026-12-06T12:00:00Z");
  expect(formatReset(null, now)).toBeNull();
  expect(formatReset(now - 1, now)).toBe("Resets now");
  expect(formatReset(now + 45 * 60_000, now)).toBe("Resets in 45m");
  expect(formatReset(now + 2 * 3_600_000 + 13 * 60_000, now)).toBe("Resets in 2h 13m");
  expect(formatReset(now + 3 * 3_600_000, now)).toBe("Resets in 3h");
  expect(formatReset(now + 3 * 86_400_000, now, "en-US")).toMatch(/^Resets Wed \d{1,2}:\d{2}/);

  expect(usageLevel(null)).toBe("normal");
  expect(usageLevel(79)).toBe("normal");
  expect(usageLevel(80)).toBe("warning");
  expect(usageLevel(95)).toBe("critical");
});

test("the title bar's headline is the more used of the plan's limits", () => {
  expect(planHeadline(null)).toBeNull();
  expect(planHeadline({ available: true, fiveHour: null, weekly: null, updatedAt: 0 })).toBeNull();
  expect(planHeadline({ available: true, fiveHour: { percent: 12, resetsAt: null }, weekly: null, updatedAt: 0 })).toBe(12);
  expect(planHeadline({ available: true, fiveHour: { percent: 12, resetsAt: null }, weekly: { percent: 64, resetsAt: null }, updatedAt: 0 })).toBe(64);
});

const codexWindow = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null = null) => ({ usedPercent, windowDurationMins, resetsAt });

test("Codex's plan limits from its account/rateLimits/read answer go by each window's length", () => {
  const now = 1_000;
  // Both limits, in the usual slots; reset times are in seconds.
  expect(codexPlanFromRateLimits({ rateLimits: { limitId: "codex", primary: codexWindow(12.5, 300, 1_800_000_000), secondary: codexWindow(40, 10_080) } }, now)).toEqual({
    available: true,
    fiveHour: { percent: 12.5, resetsAt: 1_800_000_000_000 },
    weekly: { percent: 40, resetsAt: null },
    updatedAt: now,
  });
  // A plan with only a weekly limit reports it as primary.
  expect(codexPlanFromRateLimits({ rateLimits: { primary: codexWindow(3, 10_080, 1_798_128_003), secondary: null } }, now)).toEqual({
    available: true,
    fiveHour: null,
    weekly: { percent: 3, resetsAt: 1_798_128_003_000 },
    updatedAt: now,
  });
  // Without a length, the slot decides; percentages are kept within 0-100.
  expect(codexPlanFromRateLimits({ rateLimits: { primary: codexWindow(130, null), secondary: codexWindow(-5, null) } }, now)).toMatchObject({
    fiveHour: { percent: 100 },
    weekly: { percent: 0 },
  });
  // Codex's own bucket wins over the backward-compatible view.
  expect(
    codexPlanFromRateLimits({ rateLimits: { primary: codexWindow(1, 300) }, rateLimitsByLimitId: { codex: { primary: codexWindow(77, 300) }, other: { primary: codexWindow(5, 300) } } }, now),
  ).toMatchObject({ fiveHour: { percent: 77 } });
});

test("Codex's plan reads as unavailable when it reports no limits, and as nothing when it isn't that shape", () => {
  expect(codexPlanFromRateLimits({ rateLimits: { primary: null, secondary: null } }, 5)).toEqual({ available: false, fiveHour: null, weekly: null, updatedAt: 5 });
  expect(codexPlanFromRateLimits({ rateLimits: { primary: { usedPercent: "12" } } }, 5)).toMatchObject({ available: false });
  expect(codexPlanFromRateLimits(null, 5)).toBeNull();
  expect(codexPlanFromRateLimits({ error: "nope" }, 5)).toBeNull();
});

test("Codex's rate limit updates are sparse: they replace the windows they report and keep the rest", () => {
  const known = codexPlanFromRateLimits({ rateLimits: { primary: codexWindow(10, 300, 100), secondary: codexWindow(20, 10_080, 200) } }, 1)!;
  expect(applyCodexRateLimits(known, { rateLimits: { limitId: "codex", primary: codexWindow(15, 300, 150), secondary: null } }, 2)).toEqual({
    available: true,
    fiveHour: { percent: 15, resetsAt: 150_000 },
    weekly: { percent: 20, resetsAt: 200_000 },
    updatedAt: 2,
  });
  // Another bucket's update, or one with no windows, changes nothing.
  expect(applyCodexRateLimits(known, { rateLimits: { limitId: "gpt-mini", primary: codexWindow(90, 300) } }, 2)).toBe(known);
  expect(applyCodexRateLimits(known, { rateLimits: { primary: null, secondary: null } }, 2)).toBe(known);
  expect(applyCodexRateLimits(known, null, 2)).toBe(known);
  // An update before any read, or after a read that found none, starts what's known.
  const unavailable = codexPlanFromRateLimits({ rateLimits: {} }, 1);
  expect(applyCodexRateLimits(unavailable, { rateLimits: { primary: codexWindow(50, 10_080) } }, 3)).toEqual({ available: true, fiveHour: null, weekly: { percent: 50, resetsAt: null }, updatedAt: 3 });
  expect(applyCodexRateLimits(null, { rateLimits: { primary: codexWindow(50, 300) } }, 3)).toMatchObject({ available: true, fiveHour: { percent: 50 }, weekly: null });
});
