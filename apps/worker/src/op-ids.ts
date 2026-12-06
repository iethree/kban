import type { Sql } from "./stats-store";

/** At most this many recent op ids are remembered (plus up to one prune interval). */
export const KEEP_OP_IDS = 5_000;
/** Op ids older than this are forgotten even if there's room. */
export const OP_ID_TTL_MS = 7 * 24 * 60 * 60_000;
/** Old ids are pruned once every this many new ones. */
const PRUNE_EVERY = 100;

/**
 * Op ids a project has already taken from its sockets, kept in the Durable
 * Object's SQLite so they survive eviction. Clients resend every op that
 * wasn't echoed back when they reconnect, and some ops (appending a note)
 * aren't idempotent, so a repeat must be answered without applying it again.
 */
export class OpIds {
  constructor(private sql: Sql) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS op_ids (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL)`,
    );
  }

  /** Remembers `opId`. Returns false if it was already seen, so the op must not be applied again. */
  claim(opId: string, now = Date.now()): boolean {
    const row = this.sql
      .exec(`INSERT INTO op_ids (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING RETURNING seq`, opId, now)
      .toArray()[0];
    if (!row) return false;
    const seq = Number(row.seq);
    if (seq % PRUNE_EVERY === 0) {
      this.sql.exec(`DELETE FROM op_ids WHERE seq <= ? OR at < ?`, seq - KEEP_OP_IDS, now - OP_ID_TTL_MS);
    }
    return true;
  }
}
