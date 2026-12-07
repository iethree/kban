import { LIMITS, type Doc, type Op } from "@kban/shared/types";

/**
 * How big a project is: the bytes of JSON the room stores for it (the project row plus one row per
 * card and per document). That is also roughly what `load()` holds in memory and what every
 * `init`, `reset` and export sends, so keeping it under LIMITS.projectBytes keeps projects openable.
 *
 * Not counted: the activity feed (capped at a fixed number of rows, read a page at a time and never
 * sent whole) and uploaded media (kept in R2, with its own per-file limit; cards only hold links).
 */

/** Bytes of `s` as UTF-8, without encoding it. */
export function utf8Bytes(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // 2 bytes below U+0800, 3 above; each half of a surrogate pair adds 1, so a pair is 4.
    if (c >= 0x80) n += c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 1 : 2;
  }
  return n;
}

const jsonBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

/** The project row: everything but the cards and documents, which have rows of their own. */
const projectRowBytes = ({ cards: _c, documents: _d, ...project }: Doc) => jsonBytes(project);

function tableBytes<T>(rows: Record<string, T>): number {
  let n = 0;
  for (const row of Object.values(rows)) n += jsonBytes(row);
  return n;
}

export function projectBytes(doc: Doc): number {
  return projectRowBytes(doc) + tableBytes(doc.cards) + tableBytes(doc.documents);
}

/** Change in rows whose identity changed; the reducer leaves untouched entries as they were. */
function tableDelta<T>(prev: Record<string, T>, next: Record<string, T>): number {
  if (prev === next) return 0;
  let n = 0;
  for (const [id, row] of Object.entries(next)) {
    const before = prev[id];
    if (before !== row) n += jsonBytes(row) - (before === undefined ? 0 : jsonBytes(before));
  }
  for (const [id, row] of Object.entries(prev)) if (!(id in next)) n -= jsonBytes(row);
  return n;
}

/** How many bytes `next` adds to `prev`, measuring only what changed. */
export function sizeDelta(prev: Doc, next: Doc): number {
  const { cards: pc, documents: pd, ...pp } = prev;
  const { cards: nc, documents: nd, ...np } = next;
  const projectChanged = Object.keys({ ...pp, ...np }).some((k) => pp[k as keyof typeof pp] !== np[k as keyof typeof np]);
  const project = projectChanged ? projectRowBytes(next) - projectRowBytes(prev) : 0;
  return project + tableDelta(pc, nc) + tableDelta(pd, nd);
}

/**
 * Ops the server or the desktop app sends on its own. Each adds a small, bounded amount (an icon per
 * column, one run per card), so they're let through on a full project rather than break those features.
 */
const ALWAYS_ALLOWED = new Set<Op["type"]>(["guessColumnIcon", "setCardRun"]);

/**
 * Whether to refuse an edit that takes the project from `before` to `after` bytes. Only growth past
 * the limit is refused: a project already over it (made before the limit) still opens, and every
 * edit that keeps it the same size or makes it smaller still goes through, so it can be cut down.
 */
export function refuseGrowth(op: Op | null, before: number, after: number, limit = LIMITS.projectBytes): boolean {
  if (op && ALWAYS_ALLOWED.has(op.type)) return false;
  return after > before && after > limit;
}

/**
 * The most an `/import` body may be. It's the project limit with a quarter more, because an export
 * file holds the same text as the stored project plus indentation and per-column wrapping. The
 * imported project itself must still fit in LIMITS.projectBytes (checked with refuseGrowth); this
 * only stops a huge upload from being read into memory to find that out.
 */
export const MAX_IMPORT_FILE_BYTES = Math.floor(LIMITS.projectBytes * 1.25);

export const PROJECT_FULL = "project_full";

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;

/** The error shown to whoever made the refused edit. */
export function projectFullError(after: number, limit = LIMITS.projectBytes): string {
  return (
    `This project is full: that change would make it ${mb(after)}, and a project can hold at most ${mb(limit)} of text. ` +
    "Delete cards or documents, or shorten long descriptions, to make room."
  );
}

/** The error for an `/import` body over MAX_IMPORT_FILE_BYTES. */
export function importTooLargeError(limit = MAX_IMPORT_FILE_BYTES): string {
  return `That file is too large to import: an import file can be at most ${mb(limit)}, and the project it makes at most ${mb(LIMITS.projectBytes)}.`;
}
