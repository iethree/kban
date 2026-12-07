import { normalizeDoc } from "@kban/shared/reducer";
import type { Doc } from "@kban/shared/types";
import type { Sql } from "./stats-store";

/**
 * The shape of a ProjectRoom's SQLite storage, and the steps that bring older storage up to date.
 *
 * `meta.schema_version` says which migrations a project's storage has had. Storage from before
 * versions were recorded has no `schema_version` and counts as version 0. Every migration must be
 * safe to run on storage that already has its change (version 0 storage was made by many older
 * builds, each with a different subset of the tables below), and must never be edited once
 * deployed: change the schema by adding a migration to the end of MIGRATIONS.
 *
 * Backups (see backups.ts) are stored as export files, the format `/import` takes. Old export
 * files are read by importDoc, which accepts every format the app has written, so backups need no
 * migration of their contents; only their tables are versioned here.
 */

/** The part of a Durable Object's storage that migrations use, so tests can run them on bun:sqlite. */
export interface Storage {
  sql: Sql;
  transactionSync<T>(fn: () => T): T;
}

export type Migration = {
  /** The schema version storage has once this migration has run. MIGRATIONS[i] has version i + 1. */
  version: number;
  description: string;
  up(sql: Sql): void;
};

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "Create the tables (each only if missing; older projects have some of them)",
    up(sql) {
      sql.exec(`CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS activity (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, data TEXT NOT NULL)`);
      sql.exec(
        `CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL, created_at INTEGER NOT NULL)`,
      );
      sql.exec(`CREATE TABLE IF NOT EXISTS op_ids (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL)`);
      sql.exec(
        `CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, title TEXT NOT NULL, cards INTEGER NOT NULL, documents INTEGER NOT NULL, bytes INTEGER NOT NULL)`,
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS backup_chunks (backup INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backup, part))`,
      );
    },
  },
  {
    version: 2,
    description: "Give cards from before card numbers a number and an assignee, and fill in missing project fields",
    up(sql) {
      const project = sql.exec(`SELECT value FROM meta WHERE key = 'project'`).toArray()[0];
      if (!project) return;
      const rows = (table: string) =>
        Object.fromEntries(sql.exec(`SELECT id, data FROM ${table}`).toArray().map((r) => [String(r.id), JSON.parse(String(r.data))]));
      const stored: Doc = { ...JSON.parse(String(project.value)), cards: rows("cards"), documents: rows("documents") };
      const fixed = normalizeDoc(stored);
      if (fixed === stored) return;
      const { cards, documents, ...rest } = fixed;
      sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('project', ?)`, JSON.stringify(rest));
      for (const [id, card] of Object.entries(cards)) {
        if (card !== stored.cards[id]) sql.exec(`INSERT OR REPLACE INTO cards (id, data) VALUES (?, ?)`, id, JSON.stringify(card));
      }
      // normalizeDoc only adds documents when the project had none, so there's nothing to delete.
      for (const [id, document] of Object.entries(documents)) {
        if (document !== stored.documents[id]) sql.exec(`INSERT OR REPLACE INTO documents (id, data) VALUES (?, ?)`, id, JSON.stringify(document));
      }
    },
  },
];

/** The schema version this build writes. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export const SCHEMA_TOO_NEW = "schema_too_new";

export type SchemaCheck =
  /** Storage is at SCHEMA_VERSION; `from` is the version it had before, equal to `to` when nothing ran. */
  | { ok: true; from: number; to: number }
  /**
   * Storage was written by a newer build (`found` is its version, or NaN if unreadable). It must be
   * left alone: this build doesn't know that schema and could corrupt it by writing.
   */
  | { ok: false; found: number };

/** The `meta` table holds the version, so it's the one table every schema version keeps as it is. */
const META_TABLE = `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

export function readSchemaVersion(sql: Sql): number {
  const row = sql.exec(`SELECT value FROM meta WHERE key = 'schema_version'`).toArray()[0];
  if (!row) return 0;
  const value = String(row.value);
  return /^\d{1,9}$/.test(value) ? Number(value) : NaN;
}

/**
 * Brings storage up to SCHEMA_VERSION, one migration at a time. Each migration and the version it
 * stamps are written in one transaction, so a failure leaves storage at the previous version and the
 * next start tries again from there. Storage from a newer build is not touched.
 */
export function migrate(storage: Storage, migrations: readonly Migration[] = MIGRATIONS): SchemaCheck {
  const { sql } = storage;
  sql.exec(META_TABLE);
  const from = readSchemaVersion(sql);
  const latest = migrations.length;
  if (!(from <= latest)) return { ok: false, found: from };
  for (const migration of migrations.slice(from)) {
    storage.transactionSync(() => {
      migration.up(sql);
      sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`, String(migration.version));
    });
  }
  return { ok: true, from, to: latest };
}
