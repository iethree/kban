import { expect, test } from "bun:test";
import { searchCards } from "../src/lib/search";
import type { Card, Column } from "@kban/shared/types";

const card = (number: number, fields: Partial<Card> = {}): Card => ({
  id: `c${number}`,
  number,
  title: "",
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  createdAt: 0,
  updatedAt: number,
  ...fields,
});

const cards = [
  card(1, { title: "Fix login redirect", labels: ["bug"], assignee: "ana" }),
  card(2, { title: "Search cards", description: "A quick search over every card on the board." }),
  card(3, { title: "Dark mode", description: "Respect the system theme; see the login page too.", labels: ["ui"] }),
  card(4, { title: "Relogin after expiry", assignee: "bo" }),
  card(12, { title: "Release notes" }),
];
const columns: Column[] = [
  { id: "todo", name: "To do", cardIds: ["c1", "c2", "missing"] },
  { id: "done", name: "Done", cardIds: ["c3", "c4", "c12"] },
];
const doc = { columns, cards: Object.fromEntries(cards.map((c) => [c.id, c])) };
const numbers = (query: string) => searchCards(doc, query).map((h) => h.card.number);

test("an empty query lists every card, most recently updated first", () => {
  expect(numbers("")).toEqual([12, 4, 3, 2, 1]);
  expect(numbers("   ")).toEqual([12, 4, 3, 2, 1]);
});

test("matches title, description, labels and assignee, ignoring case", () => {
  expect(numbers("SEARCH")).toEqual([2]);
  expect(numbers("theme")).toEqual([3]);
  expect(numbers("bug")).toEqual([1]);
  expect(numbers("bo")).toEqual([4, 2]);
});

test("ranks a title match above a description one, and a word start above a mid-word one", () => {
  expect(numbers("login")).toEqual([1, 4, 3]);
});

test("every word has to match somewhere on the card", () => {
  expect(numbers("login ana")).toEqual([1]);
  expect(numbers("login nobody")).toEqual([]);
});

test("finds a card by its number", () => {
  expect(numbers("#12")).toEqual([12]);
  expect(numbers("12")).toEqual([12]);
  expect(numbers("#99")).toEqual([]);
});

test("gives each hit its column and, for description-only matches, a snippet", () => {
  const [hit] = searchCards(doc, "theme");
  expect(hit!.column.id).toBe("done");
  expect(hit!.snippet).toBe("Respect the system theme; see the login page too.");
  expect(searchCards(doc, "dark")[0]!.snippet).toBeUndefined();
});

test("cuts long snippets around the match", () => {
  const long = card(7, { description: `${"a ".repeat(60)}needle${" b".repeat(80)}` });
  const [hit] = searchCards({ columns: [{ id: "x", name: "X", cardIds: [long.id] }], cards: { [long.id]: long } }, "needle");
  expect(hit!.snippet!.startsWith("…")).toBe(true);
  expect(hit!.snippet!.endsWith("…")).toBe(true);
  expect(hit!.snippet).toContain("needle");
});

test("stops at the limit", () => {
  expect(searchCards(doc, "", 2)).toHaveLength(2);
});
