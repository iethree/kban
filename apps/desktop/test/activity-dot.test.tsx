import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityDot } from "../src/renderer/ActivityDot";

test("a project with working agents shows the board's dot-matrix equalizer, not a plain dot", () => {
  const html = renderToStaticMarkup(<ActivityDot activity="running" />);
  expect(html).toContain("is-running");
  expect(html).toContain("run-eq");
  expect(html).toContain('aria-label="Agents working"');
});

test("other statuses keep the plain dot", () => {
  for (const activity of ["needs-you", "failed", "unseen"] as const) {
    const html = renderToStaticMarkup(<ActivityDot activity={activity} />);
    expect(html).toContain(`is-${activity}`);
    expect(html).not.toContain("run-eq");
  }
});

test("no status, no dot", () => {
  expect(renderToStaticMarkup(<ActivityDot activity={null} />)).toBe("");
});
