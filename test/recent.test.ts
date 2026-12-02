import { expect, test } from "bun:test";
import { SHOWN, visibleRecent, type RecentProject } from "../src/client/lib/recent";
import { toShortId } from "../src/shared/ids";

const projects: RecentProject[] = Array.from({ length: 40 }, (_, i) => ({
  id: toShortId(crypto.randomUUID()),
  title: i === 30 ? "Launch plan" : `Board ${i}`,
  visitedAt: 1000 - i,
}));

test("without a search, lists only the most recent few", () => {
  const shown = visibleRecent(projects, "");
  expect(shown).toHaveLength(SHOWN);
  expect(shown[0]).toBe(projects[0]!);
  expect(visibleRecent(projects, "   ")).toHaveLength(SHOWN);
});

test("a search finds projects past the first few", () => {
  expect(visibleRecent(projects, "launch")).toEqual([projects[30]!]);
  expect(visibleRecent(projects, " LAUNCH ")).toEqual([projects[30]!]);
});

test("a search lists every match, not just the first few", () => {
  expect(visibleRecent(projects, "board")).toHaveLength(39);
});

test("a search matches the project id", () => {
  expect(visibleRecent(projects, projects[35]!.id)).toEqual([projects[35]!]);
});
