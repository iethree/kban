/**
 * The app's local database. In the app it is `node:sqlite`; tests pass `bun:sqlite`, which has the
 * same shape for the calls used here.
 */
export interface SqlStatement {
  all(...params: SqlValue[]): unknown[];
  get(...params: SqlValue[]): unknown;
  run(...params: SqlValue[]): unknown;
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
}

export type SqlValue = string | number | null | Uint8Array;

/** Each entry upgrades the schema by one version; never edit an entry once released. */
const MIGRATIONS = [
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     origin TEXT NOT NULL,
     title TEXT NOT NULL,
     repo_path TEXT NOT NULL UNIQUE,
     key_sealed BLOB,
     settings TEXT NOT NULL DEFAULT '{}',
     added_at INTEGER NOT NULL
   )`,
  // App-wide secrets, such as the Anthropic API key, sealed like project keys.
  `CREATE TABLE secrets (
     name TEXT PRIMARY KEY,
     sealed BLOB NOT NULL
   )`,
];

export function migrate(db: SqlDatabase) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
