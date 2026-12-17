import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { MainApi, PlanUsage } from "../src/ipc/contract";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let PlanUsageMeter: typeof import("../src/renderer/PlanUsageMeter").PlanUsageMeter;
let ContextMeter: typeof import("../src/renderer/chat/UsageMeter").ContextMeter;
let filledCells: typeof import("../src/renderer/UsageGrid").filledCells;
let plan: PlanUsage | null = null;
let codexPlan: PlanUsage | null = null;
let spend: ReturnType<MainApi["agents:spend"]> | null = null;
const calls: string[] = [];

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The renderer's bridge to the main process: only what the meters ask for.
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, projectId?: string) => {
      calls.push(channel);
      if (channel === "agents:planUsage") return plan;
      if (channel === "agents:codexPlanUsage") return codexPlan;
      if (channel === "agents:spend" && projectId === "project") return spend;
      throw new Error(`Unexpected request ${channel} for ${projectId}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ PlanUsageMeter } = await import("../src/renderer/PlanUsageMeter"));
  ({ ContextMeter } = await import("../src/renderer/chat/UsageMeter"));
  ({ filledCells } = await import("../src/renderer/UsageGrid"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  plan = null;
  codexPlan = null;
  spend = null;
  calls.length = 0;
});

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return host;
}

/** The meter's own grids (not the card's): how many squares each has filled, and their level. */
const grids = (host: HTMLElement) =>
  [...host.querySelectorAll(".usage-meter > .usage-grid")].map((g) => ({
    cells: g.querySelectorAll(".usage-cell").length,
    filled: g.querySelectorAll(".usage-cell.is-filled").length,
    warning: g.querySelectorAll(".usage-cell.is-warning").length,
    critical: g.querySelectorAll(".usage-cell.is-critical").length,
  }));

const labels = (host: HTMLElement) => [...host.querySelectorAll(".usage-label")].map((l) => l.firstChild?.textContent);

test("the title bar has one text-free grid for the highest limit and one tooltip with both plans", async () => {
  plan = { available: true, fiveHour: { percent: 85, resetsAt: null }, weekly: { percent: 71.6, resetsAt: null }, updatedAt: Date.now() };
  codexPlan = { available: true, fiveHour: { percent: 20, resetsAt: null }, weekly: { percent: 97, resetsAt: Date.now() + 2 * 60 * 60_000 }, updatedAt: Date.now() };
  const host = await render(<PlanUsageMeter />);
  expect(host.querySelectorAll(".usage-meter")).toHaveLength(1);
  const meter = host.querySelector<HTMLElement>(".usage-meter.is-below")!;
  expect(meter.tabIndex).toBe(0);
  expect(grids(host)).toEqual([{ cells: 16, filled: 15, warning: 0, critical: 15 }]);
  expect(meter.getAttribute("aria-label")).toBe("Claude: 5-hour limit 85%, Weekly limit 72%, Codex: 5-hour limit 20%, Weekly limit 97%");
  expect(meter.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
  const tooltip = meter.querySelector('[role="tooltip"]')!;
  expect(meter.textContent).toBe(tooltip.textContent);
  expect([...tooltip.querySelectorAll(".usage-heading")].map((h) => h.firstChild?.textContent)).toEqual(["Claude", "Codex"]);
  expect(labels(host)).toEqual(["5-hour limit", "Weekly limit", "5-hour limit", "Weekly limit"]);
  expect([...tooltip.querySelectorAll(".usage-pct")].map((p) => p.textContent)).toEqual(["85%", "72%", "20%", "97%"]);
  expect(tooltip.querySelectorAll(".usage-label small")[3]?.textContent).toBe("Resets in 2h");
  expect(calls).not.toContain("agents:spend");

  // Opening the tooltip refreshes both plans, including which limit drives the grid.
  calls.length = 0;
  codexPlan = { ...codexPlan, weekly: null, updatedAt: Date.now() };
  await act(async () => meter.focus());
  expect(calls).toEqual(["agents:planUsage", "agents:codexPlanUsage"]);
  expect(grids(host)).toEqual([{ cells: 16, filled: 14, warning: 14, critical: 0 }]);
  expect(labels(host)).toEqual(["5-hour limit", "Weekly limit", "5-hour limit"]);

  await act(async () => meter.blur());
  plan = { ...plan, fiveHour: null, updatedAt: Date.now() };
  codexPlan = null;
  await act(async () => {
    meter.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  expect(grids(host)).toEqual([{ cells: 16, filled: 11, warning: 0, critical: 0 }]);
  expect(meter.getAttribute("aria-label")).toBe("Claude: Weekly limit 72%");
});

test("each provider can appear alone with only its reported limits", async () => {
  plan = { available: true, fiveHour: null, weekly: { percent: 50, resetsAt: null }, updatedAt: Date.now() };
  const claude = await render(<PlanUsageMeter />);
  expect(claude.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Claude: Weekly limit 50%");
  expect(grids(claude)).toEqual([{ cells: 16, filled: 8, warning: 0, critical: 0 }]);

  plan = { available: false, fiveHour: null, weekly: null, updatedAt: Date.now() };
  codexPlan = { available: true, fiveHour: null, weekly: { percent: 0, resetsAt: null }, updatedAt: Date.now() };
  const codex = await render(<PlanUsageMeter />);
  expect(codex.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Codex: Weekly limit 0%");
  expect(grids(codex)).toEqual([{ cells: 16, filled: 0, warning: 0, critical: 0 }]);
});

test("today's project spend and budget warning appear only in the tooltip", async () => {
  plan = { available: true, fiveHour: { percent: 25, resetsAt: null }, weekly: null, updatedAt: Date.now() };
  spend = { today: 4, dailyBudget: 5, label: "$4.00 of $5 today" };
  const host = await render(<PlanUsageMeter projectId="project" />);
  const tooltip = host.querySelector('[role="tooltip"]')!;
  expect(tooltip.querySelector(".usage-note")?.textContent).toContain(spend.label);
  expect(host.textContent).toBe(tooltip.textContent);
  expect(host.querySelector(".usage-plan.is-near")).not.toBeNull();
  expect(grids(host)).toEqual([{ cells: 16, filled: 4, warning: 0, critical: 0 }]);
});

test("without plan limits the grid remains accessible only if there is spending or a budget", async () => {
  plan = { available: false, fiveHour: null, weekly: null, updatedAt: Date.now() };
  spend = { today: 0, dailyBudget: null, label: "$0.00 today" };
  const empty = await render(<PlanUsageMeter projectId="project" />);
  expect(empty.querySelector(".usage-meter")).toBeNull();

  spend = { today: 1.23, dailyBudget: null, label: "$1.23 today" };
  const host = await render(<PlanUsageMeter projectId="project" />);
  expect(grids(host)).toEqual([{ cells: 16, filled: 0, warning: 0, critical: 0 }]);
  expect(labels(host)).toEqual([]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toContain(spend.label);
  expect(host.querySelector(".usage-pop .usage-note")?.textContent).toContain(spend.label);
});

test("the session panel shows only the session's context", async () => {
  const host = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} />);
  expect(labels(host)).toEqual(["Context"]);
  expect(host.querySelector(".usage-pct")?.textContent).toBe("25%");
  expect(grids(host)).toEqual([{ cells: 16, filled: 4, warning: 0, critical: 0 }]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Context 25%");
  expect(host.querySelector(".usage-label small")?.textContent).toBe("50k of 200k tokens");
});

test("an empty or unknown context leaves every square gray", async () => {
  const host = await render(<ContextMeter context={null} />);
  expect(grids(host)).toEqual([{ cells: 16, filled: 0, warning: 0, critical: 0 }]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Context unknown");
});

test("squares fill in proportion, show any use, and are all filled only when full", () => {
  expect(filledCells(null)).toBe(0);
  expect(filledCells(0)).toBe(0);
  expect(filledCells(0.1)).toBe(1);
  expect(filledCells(50)).toBe(8);
  expect(filledCells(99.9)).toBe(15);
  expect(filledCells(100)).toBe(16);
  expect(filledCells(130)).toBe(16);
});

test("the context meter's card shows a session's cost when given one, and nothing otherwise", async () => {
  const withCost = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} costUsd={1.234} />);
  expect(withCost.querySelector(".usage-note")?.textContent).toBe("$1.23 spent");
  document.body.innerHTML = "";
  const without = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} />);
  expect(without.querySelector(".usage-note")).toBeNull();
  const nothingYet = await render(<ContextMeter context={null} costUsd={0} />);
  expect(nothingYet.querySelector(".usage-note")).toBeNull();
});
