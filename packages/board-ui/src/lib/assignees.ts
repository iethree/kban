import type { Card } from "@kban/shared/types";

export interface AssigneeSuggestion {
  name: string;
  /** How many of the project's cards are assigned to this name (or, for comment names, involve it). */
  count: number;
}

/**
 * Everyone assigned to a card in the project, most-used first, filtered by
 * what's been typed: names starting with the query come before names that
 * merely contain it.
 */
export function assigneeSuggestions(cards: Record<string, Card>, query: string, limit = 8): AssigneeSuggestion[] {
  const counts = new Map<string, number>();
  for (const card of Object.values(cards)) {
    const name = card.assignee.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return rank(counts, query, limit);
}

/**
 * Names to sign a comment with: the same people as assignees, plus anyone who has signed a
 * person's comment in the project. `count` is how many cards each name is assigned to or
 * commented on. Agents' comment names aren't offered: they're not who a person writes as.
 */
export function commentNameSuggestions(cards: Record<string, Card>, query: string, limit = 8): AssigneeSuggestion[] {
  const counts = new Map<string, number>();
  for (const card of Object.values(cards)) {
    const names = new Set<string>();
    if (card.assignee.trim()) names.add(card.assignee.trim());
    for (const c of card.comments ?? []) if (c.by === "user" && c.author.trim()) names.add(c.author.trim());
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return rank(counts, query, limit);
}

function rank(counts: Map<string, number>, query: string, limit: number): AssigneeSuggestion[] {
  const q = query.trim().toLowerCase();
  const score = (name: string) => {
    if (!q) return 0;
    const lower = name.toLowerCase();
    if (lower.startsWith(q)) return 0;
    return lower.includes(q) ? 1 : -1;
  };
  return [...counts]
    .map(([name, count]) => ({ name, count, rank: score(name) }))
    .filter((s) => s.rank >= 0)
    .sort((a, b) => a.rank - b.rank || b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(({ name, count }) => ({ name, count }));
}
