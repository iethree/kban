import { labelCounts } from "@kban/shared/labels";
import type { Card } from "@kban/shared/types";

export interface LabelSuggestion {
  name: string;
  /** How many of the project's cards carry this label. */
  count: number;
}

/**
 * Every label used in the project except those in `exclude` (the card's own), most-used first,
 * filtered by what's been typed: names starting with the query come before names that merely
 * contain it.
 */
export function labelSuggestions(cards: Record<string, Card>, query: string, exclude: string[] = [], limit = 8): LabelSuggestion[] {
  const skip = new Set(exclude.map((l) => l.toLowerCase()));
  const q = query.trim().toLowerCase();
  const rank = (name: string) => {
    if (!q) return 0;
    const lower = name.toLowerCase();
    if (lower.startsWith(q)) return 0;
    return lower.includes(q) ? 1 : -1;
  };
  return [...labelCounts(cards)]
    .filter(([name]) => !skip.has(name.toLowerCase()))
    .map(([name, count]) => ({ name, count, rank: rank(name) }))
    .filter((s) => s.rank >= 0)
    .sort((a, b) => a.rank - b.rank || b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(({ name, count }) => ({ name, count }));
}
