import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Card, CardRun } from "@kban/shared/types";
import { CardBody } from "../src/Card";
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

test("a running agent whose process the app sees live is never stale, however long its turn", () => {
  const html = renderToStaticMarkup(<RunBadge run={run({ updatedAt: Date.now() - 60 * 60_000 })} live />);
  expect(html).toContain("run-eq");
  expect(html).not.toContain("run-stale");
});

test("on a board card the run badge sits beside the title, not in the meta row", () => {
  const card: Card = {
    id: "c1",
    number: 7,
    title: "Ship it",
    description: "",
    priority: "none",
    size: "none",
    assignee: "",
    run: run({}),
    createdAt: 0,
    updatedAt: 0,
  };
  const html = renderToStaticMarkup(<CardBody card={card} labelColors={undefined} />);
  const head = html.slice(html.indexOf("card-head"), html.indexOf("card-meta"));
  expect(head).toContain("card-title");
  expect(head).toContain("run-eq");
  expect(html.slice(html.indexOf("card-meta"))).not.toContain("run-badge");
});
