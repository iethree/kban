import { expect, test } from "bun:test";
import { labelSuggestions } from "../src/lib/labels";
import type { Card } from "@kban/shared/types";

const card = (id: string, labels?: string[]) =>
  ({ id, number: 1, title: id, description: "", priority: "none", size: "none", assignee: "", labels, createdAt: 0, updatedAt: 0 }) as Card;
const cards = Object.fromEntries(
  [card("a", ["bug", "ui"]), card("b", ["bug"]), card("c"), card("d", ["docs", "Backend"])].map((c) => [c.id, c]),
);

test("lists every label used in the project, most-used first", () => {
  expect(labelSuggestions(cards, "")).toEqual([
    { name: "bug", count: 2 },
    { name: "Backend", count: 1 },
    { name: "docs", count: 1 },
    { name: "ui", count: 1 },
  ]);
});

test("leaves out the card's own labels, ignoring case", () => {
  expect(labelSuggestions(cards, "", ["BUG", "ui"]).map((s) => s.name)).toEqual(["Backend", "docs"]);
});

test("filters by what's typed, prefix matches first", () => {
  expect(labelSuggestions(cards, "b").map((s) => s.name)).toEqual(["bug", "Backend"]);
  expect(labelSuggestions(cards, "U").map((s) => s.name)).toEqual(["ui", "bug"]);
  expect(labelSuggestions(cards, "zzz")).toEqual([]);
});
