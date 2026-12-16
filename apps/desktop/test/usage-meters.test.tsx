import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { PlanUsage } from "../src/ipc/contract";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let PlanUsageMeter: typeof import("../src/renderer/PlanUsageMeter").PlanUsageMeter;
let ContextMeter: typeof import("../src/renderer/chat/UsageMeter").ContextMeter;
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

const labels = (host: HTMLElement) => [...host.querySelectorAll(".usage-label")].map((l) => l.firstChild?.textContent);

test("the title bar shows the plan's two limits and the higher percentage, not the context", async () => {
  plan = { available: true, fiveHour: { percent: 20, resetsAt: null }, weekly: { percent: 71.6, resetsAt: null }, updatedAt: Date.now() };
  const host = await render(<PlanUsageMeter />);
  expect(labels(host)).toEqual(["5-hour limit", "Weekly limit"]);
  expect(host.querySelector(".usage-headline")?.textContent).toBe("72%");
  expect(host.querySelector(".usage-meter.is-below")).not.toBeNull();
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
  expect(host.querySelectorAll(".usage-rings")[0]?.querySelectorAll("circle")).toHaveLength(2);
});

test("the context ring's card shows a session's cost when given one, and nothing otherwise", async () => {
  const withCost = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} costUsd={1.234} />);
  expect(withCost.querySelector(".usage-note")?.textContent).toBe("$1.23 spent");
  document.body.innerHTML = "";
  const without = await render(<ContextMeter context={{ used: 50_000, max: 200_000, model: "m" }} />);
  expect(without.querySelector(".usage-note")).toBeNull();
  const nothingYet = await render(<ContextMeter context={null} costUsd={0} />);
  expect(nothingYet.querySelector(".usage-note")).toBeNull();
});
