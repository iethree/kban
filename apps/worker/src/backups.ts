import type { Actor } from "@kban/shared/activity";
import type { Doc } from "@kban/shared/types";
import { exportDoc } from "@kban/shared/validate";
import { utf8Bytes } from "./project-size";
import type { Sql } from "./stats-store";

/** How many backups a project keeps. Older ones are deleted when a new one is saved; they don't expire otherwise. */
export const KEEP_BACKUPS = 5;
/**
 * UTF-16 code units per stored chunk. Each is at most 3 bytes of UTF-8, so a chunk stays well under
 * the 2 MB a Durable Object's SQLite allows in one row, while a whole backup (up to the project
 * limit, 8 MB) does not fit in one.
 */
export const CHUNK_UNITS = 500_000;

/** Why the project was replaced: by an uploaded file, or by restoring another backup. */
export type BackupReason = "import" | "restore";

export type BackupInfo = {
  id: number;
  /** When the backup was taken, in ms: just before the project was replaced. */
  at: number;
  reason: BackupReason;
  /** Who replaced the project. */
  by: Actor;
  title: string;
  cards: number;
  documents: number;
  /** Size of the export file, in bytes. */
  bytes: number;
};

/**
 * Copies of a project taken just before an import (or a restore) replaced it, so a mistaken import
 * can be undone. Each is the project's export file (`exportDoc`), the same format `/import` takes,
 * kept in the Durable Object's SQLite in chunks. Only the newest KEEP_BACKUPS are kept.
 */
export class Backups {
  constructor(private sql: Sql) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, title TEXT NOT NULL, cards INTEGER NOT NULL, documents INTEGER NOT NULL, bytes INTEGER NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS backup_chunks (backup INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backup, part))`,
    );
  }

  /** Saves `doc` as a new backup, deletes those past KEEP_BACKUPS, and returns the new one's id. */
  save(doc: Doc, reason: BackupReason, by: Actor, now = Date.now()): number {
    const file = JSON.stringify(exportDoc(doc));
    const id = Number(
      this.sql
        .exec(
          `INSERT INTO backups (at, reason, actor, title, cards, documents, bytes) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          now,
          reason,
          by,
          doc.title,
          Object.keys(doc.cards).length,
          Object.keys(doc.documents).length,
          utf8Bytes(file),
        )
        .toArray()[0]!.id,
    );
    splitChunks(file).forEach((data, part) => {
      this.sql.exec(`INSERT INTO backup_chunks (backup, part, data) VALUES (?, ?, ?)`, id, part, data);
    });
    this.sql.exec(`DELETE FROM backup_chunks WHERE backup <= ?`, id - KEEP_BACKUPS);
    this.sql.exec(`DELETE FROM backups WHERE id <= ?`, id - KEEP_BACKUPS);
    return id;
  }

  /** Newest first. */
  list(): BackupInfo[] {
    return this.sql
      .exec(`SELECT id, at, reason, actor, title, cards, documents, bytes FROM backups ORDER BY id DESC`)
      .toArray()
      .map((r) => ({
        id: Number(r.id),
        at: Number(r.at),
        reason: r.reason as BackupReason,
        by: r.actor as Actor,
        title: String(r.title),
        cards: Number(r.cards),
        documents: Number(r.documents),
        bytes: Number(r.bytes),
      }));
  }

  /** The backup's export file (JSON text), or null if there's no backup with that id. */
  file(id: number): string | null {
    if (!this.sql.exec(`SELECT 1 FROM backups WHERE id = ?`, id).toArray().length) return null;
    const parts = this.sql.exec(`SELECT data FROM backup_chunks WHERE backup = ? ORDER BY part`, id).toArray();
    return parts.map((r) => String(r.data)).join("");
  }
}

/** Splits `text` into pieces of at most CHUNK_UNITS, never between the two halves of a surrogate pair. */
export function splitChunks(text: string, size = CHUNK_UNITS): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    const last = text.charCodeAt(end - 1);
    // A high surrogate here means its pair continues past `end`: stop before it, or (in a chunk too small for that) after its pair.
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end += end - 1 > start ? -1 : 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}
