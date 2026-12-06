import type { Card } from "./types";

/** Every label used on a card in the project, with how many cards carry it. */
export function labelCounts(cards: Record<string, Card>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const card of Object.values(cards)) {
    for (const label of card.labels ?? []) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

/**
 * Rewrites names to the spelling the project already uses for them, ignoring case, so "BUG"
 * typed by one person joins the "bug" label others use. Names the project hasn't used stay as given.
 */
export function spellLabels(cards: Record<string, Card>, names: string[]): string[] {
  const known = new Map<string, string>();
  for (const name of labelCounts(cards).keys()) if (!known.has(name.toLowerCase())) known.set(name.toLowerCase(), name);
  return names.map((name) => known.get(name.trim().toLowerCase()) ?? name);
}
