import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { PlanUsage } from "../src/ipc/contract";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let PlanUsageMeter: typeof import("../src/renderer/PlanUsageMeter").PlanUsageMeter;
let ContextMeter: typeof import("../src/renderer/chat/UsageMeter").ContextMeter;
let filledCells: typeof import("../src/renderer/UsageGrid").filledCells;
let plan: PlanUsage | null = null;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The renderer's bridge to the main process: only what the meters ask for.
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string) => (channel === "agents:planUsage" ? plan : null),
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
  [...host.querySelectorAll(".usage-grids > .usage-grid")].map((g) => ({
    cells: g.querySelectorAll(".usage-cell").length,
    filled: g.querySelectorAll(".usage-cell.is-filled").length,
    warning: g.querySelectorAll(".usage-cell.is-warning").length,
    critical: g.querySelectorAll(".usage-cell.is-critical").length,
  }));

const labels = (host: HTMLElement) => [...host.querySelectorAll(".usage-label")].map((l) => l.firstChild?.textContent);

test("the title bar shows the plan's two limits and the higher percentage, not the context", async () => {
  plan = { available: true, fiveHour: { percent: 20, resetsAt: null }, weekly: { percent: 71.6, resetsAt: null }, updatedAt: Date.now() };
  const host = await render(<PlanUsageMeter />);
  expect(labels(host)).toEqual(["5-hour limit", "Weekly limit"]);
  expect(host.querySelector(".usage-headline")?.textContent).toBe("72%");
  expect(host.querySelector(".usage-meter.is-below")).not.toBeNull();
  expect(grids(host)).toEqual([
    { cells: 40, filled: 8, warning: 0, critical: 0 },
    { cells: 40, filled: 29, warning: 0, critical: 0 },
  ]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("5-hour limit 20%, Weekly limit 72%");
});

test("a limit's squares turn amber near full and red at the limit", async () => {
  plan = { available: true, fiveHour: { percent: 85, resetsAt: null }, weekly: { percent: 97, resetsAt: null }, updatedAt: Date.now() };
  const host = await render(<PlanUsageMeter />);
  expect(grids(host)).toEqual([
    { cells: 40, filled: 34, warning: 34, critical: 0 },
    { cells: 40, filled: 39, warning: 0, critical: 39 },
  ]);
});

test("the title bar hides the meter when Claude Code isn't signed in with a plan", async () => {
  plan = { available: false, fiveHour: null, weekly: null, updatedAt: Date.now() };
  const host = await render(<PlanUsageMeter />);
  expect(host.querySelector(".usage-meter")).toBeNull();
});

test("the session panel shows only the session's context", async () => {
  const host = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} />);
  expect(labels(host)).toEqual(["Context"]);
  expect(host.querySelector(".usage-pct")?.textContent).toBe("25%");
  expect(grids(host)).toEqual([{ cells: 40, filled: 10, warning: 0, critical: 0 }]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Context 25%");
  expect(host.querySelector(".usage-label small")?.textContent).toBe("50k of 200k tokens");
});

test("an empty or unknown context leaves every square gray", async () => {
  const host = await render(<ContextMeter context={null} />);
  expect(grids(host)).toEqual([{ cells: 40, filled: 0, warning: 0, critical: 0 }]);
  expect(host.querySelector(".usage-meter")?.getAttribute("aria-label")).toBe("Context unknown");
});

test("squares fill in proportion, show any use, and are all filled only when full", () => {
  expect(filledCells(null)).toBe(0);
  expect(filledCells(0)).toBe(0);
  expect(filledCells(0.1)).toBe(1);
  expect(filledCells(50)).toBe(20);
  expect(filledCells(99.9)).toBe(39);
  expect(filledCells(100)).toBe(40);
  expect(filledCells(130)).toBe(40);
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
