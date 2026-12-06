/**
 * How agents move cards through a board, shared by the CLI and the desktop app: which column is
 * "to do", "in progress" and "done", and how notes on a card are written.
 */

type Named = { name: string };

function columnLike<C extends Named>(columns: readonly C[], pattern: RegExp, fallback: (cols: readonly C[]) => C | undefined) {
  return columns.find((c) => pattern.test(c.name)) ?? fallback(columns);
}

/** Where agents look for work: a column named like "Todo"/"Next"/"Ready", else the first column. */
export const todoColumnOf = <C extends Named>(columns: readonly C[]) =>
  columnLike(columns, /\b(to[ -]?do|next|up next|ready|selected)\b/i, (cols) => cols[0]);

/** Where claimed cards go: a column named like "In progress"/"Doing", else the second column. */
export const progressColumnOf = <C extends Named>(columns: readonly C[]) =>
  columnLike(columns, /progress|doing|active|working|wip|started/i, (cols) => cols[1] ?? cols[0]);

/** Where finished cards go: a column named like "Done"/"Complete", else the last column. */
export const doneColumnOf = <C extends Named>(columns: readonly C[]) =>
  columnLike(columns, /\b(done|complete|completed|finished|shipped|closed|released)\b/i, (cols) => cols.at(-1));

export const timestamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** A note appended to a card's description: "**2026-12-06 14:01 UTC · claude — done:** text". */
export function logEntry(text: string, who: string, now = Date.now(), label = ""): string {
  const body = text.trim();
  const head = `**${timestamp(now)} · ${who}${label ? ` — ${label}` : ""}:**`;
  return body.includes("\n") ? `${head}\n\n${body}` : `${head} ${body}`;
}
