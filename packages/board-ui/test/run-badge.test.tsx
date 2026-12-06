import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CardRun } from "@kban/shared/types";
import { RunBadge } from "../src/ui";

const run = (over: Partial<CardRun>): CardRun => ({
  state: "running",
  sessionId: "s1",
  machine: "",
  person: "",
  updatedAt: Date.now(),
  ...over,
});

test("a working agent shows the dot-matrix equalizer instead of the dot", () => {
  const html = renderToStaticMarkup(<RunBadge run={run({})} />);
  expect(html).toContain("run-eq");
  expect(html.match(/<i>/g)).toHaveLength(4);
  expect(html).not.toContain("run-dot");
});

test("other states keep the plain dot", () => {
  for (const state of ["needs-you", "idle", "failed"] as const) {
    const html = renderToStaticMarkup(<RunBadge run={run({ state })} />);
    expect(html).toContain("run-dot");
    expect(html).not.toContain("run-eq");
  }
});

test("a running agent that stopped reporting is stale, not animated", () => {
  const html = renderToStaticMarkup(<RunBadge run={run({ updatedAt: Date.now() - 60 * 60_000 })} />);
  expect(html).toContain("run-stale");
  expect(html).not.toContain("run-eq");
});
