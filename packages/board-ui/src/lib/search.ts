import type { Card, Column, Doc } from "@kban/shared/types";

export interface CardHit {
  card: Card;
  column: Column;
  /** A piece of the description around the first word matched only there, when the title doesn't show why the card matched. */
  snippet?: string;
}

const SNIPPET_BEFORE = 30;
const SNIPPET_LENGTH = 110;

/**
 * Finds cards by number, title, description, labels and assignee. Every word of the query has to
 * appear in one of them (case doesn't matter); `#12` or `12` finds card #12. Best matches come
 * first, title matches above description ones, then the most recently updated. An empty query
 * lists the most recently updated cards.
 */
export function searchCards(doc: Pick<Doc, "columns" | "cards">, query: string, limit = 50): CardHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: (CardHit & { score: number })[] = [];
  for (const column of doc.columns) {
    for (const id of column.cardIds) {
      const card = doc.cards[id];
      if (!card) continue;
      const scored = score(card, terms);
      if (scored) hits.push({ card, column, ...scored });
    }
  }
  hits.sort((a, b) => b.score - a.score || b.card.updatedAt - a.card.updatedAt);
  return hits.slice(0, limit).map(({ score: _, ...hit }) => hit);
}

function score(card: Card, terms: string[]): { score: number; snippet?: string } | null {
  if (!terms.length) return { score: 0 };
  const title = card.title.toLowerCase();
  const description = card.description.toLowerCase();
  const labels = (card.labels ?? []).map((l) => l.toLowerCase());
  const assignee = card.assignee.toLowerCase();
  let total = 0;
  let snippetAt = -1;
  for (const term of terms) {
    const number = /^#?(\d+)$/.exec(term);
    let s = 0;
    if (number && Number(number[1]) === card.number) s += 100;
    else if (term.startsWith("#") && number) return null;
    const inTitle = title.indexOf(term);
    if (inTitle >= 0) s += inTitle === 0 || /\W/.test(title[inTitle - 1]!) ? 12 : 8;
    if (labels.some((l) => l === term)) s += 6;
    else if (labels.some((l) => l.includes(term))) s += 4;
    if (assignee.includes(term)) s += 4;
    const inDescription = description.indexOf(term);
    if (inDescription >= 0) {
      s += 1;
      if (inTitle < 0 && snippetAt < 0) snippetAt = inDescription;
    }
    if (!s) return null;
    total += s;
  }
  return { score: total, snippet: snippetAt >= 0 ? snippet(card.description, snippetAt) : undefined };
}

/** About a line of the description around `at`, on one line, with ellipses where it was cut. */
function snippet(text: string, at: number): string {
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, start + SNIPPET_LENGTH);
  const piece = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${piece}${end < text.length ? "…" : ""}`;
}
