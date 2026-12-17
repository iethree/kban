import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDoc } from "@kban/shared/reducer";
import type { Card, CardRun } from "@kban/shared/types";
import { BoardView } from "../src/BoardView";
import { CardBody } from "../src/Card";
import { ListView } from "../src/ListView";
import { CardRunContext, RunBadge } from "../src/ui";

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

test("on a board card the run badge sits beside the title, not in the meta row", () => {
  const html = renderToStaticMarkup(<CardBody card={card} labelColors={undefined} />);
  const head = html.slice(html.indexOf("card-head"), html.indexOf("card-meta"));
  expect(head).toContain("card-title");
  expect(head).toContain("run-eq");
  expect(html.slice(html.indexOf("card-meta"))).not.toContain("run-badge");
});

test("board and list show one equalizer for local work even with a missing or stale report", () => {
  const old = run({ updatedAt: 0 });
  const runs = new Map([[card.id, { run: old, live: true }]]);
  for (const View of [BoardView, ListView]) {
    for (const report of [undefined, old]) {
      const doc = emptyDoc();
      doc.columns = [{ id: "doing", name: "Doing", cardIds: [card.id] }];
      doc.cards[card.id] = { ...card, run: report };
      const view = <View projectId="p1" doc={doc} dispatch={() => {}} onOpenCard={() => {}} />;
      const html = renderToStaticMarkup(<CardRunContext.Provider value={runs}>{view}</CardRunContext.Provider>);
      expect(html.match(/run-eq/g)).toHaveLength(1);
      expect(html).not.toContain("run-stale");
      const remote = renderToStaticMarkup(view);
      expect(remote).not.toContain("run-eq");
      expect(remote.includes("run-stale")).toBe(!!report);
    }
  }
});
