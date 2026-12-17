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
  // Agent sessions (ids are the Agent SDK's session ids) and the tool calls they made.
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     card_id TEXT,
     role TEXT NOT NULL DEFAULT 'worker',
     cwd TEXT NOT NULL,
     title TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL,
     cost_usd REAL NOT NULL DEFAULT 0,
     error TEXT,
     forked_from TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX sessions_project ON sessions (project_id, created_at);
   CREATE INDEX sessions_card ON sessions (card_id);
   CREATE TABLE tool_calls (
     session_id TEXT NOT NULL,
     tool_use_id TEXT NOT NULL,
     tool TEXT NOT NULL,
     summary TEXT NOT NULL,
     ok INTEGER NOT NULL,
     duration_ms INTEGER,
     at INTEGER NOT NULL,
     PRIMARY KEY (session_id, tool_use_id)
   )`,
  // The worktree a parallel worker runs in, until its commit lands.
  `CREATE TABLE worktrees (
     session_id TEXT PRIMARY KEY,
     path TEXT NOT NULL,
     branch TEXT NOT NULL,
     target TEXT NOT NULL
   )`,
  // Agents now run the Claude Code CLI with its own sign-in: forget the API key the app used to keep.
  `DELETE FROM secrets WHERE name = 'anthropic_api_key'`,
  // Model and effort: the app's defaults (as JSON values by name), and each session's own choice.
  `CREATE TABLE app_settings (
     name TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
   ALTER TABLE sessions ADD COLUMN model TEXT;
   ALTER TABLE sessions ADD COLUMN effort TEXT`,
  // Landings under way, so one cut short by a crash or quit is finished or undone on the next start.
  `CREATE TABLE landings (
     repo TEXT NOT NULL,
     branch TEXT NOT NULL,
     path TEXT NOT NULL,
     target TEXT NOT NULL,
     start_head TEXT NOT NULL,
     commits INTEGER NOT NULL,
     commit_sha TEXT,
     started_at INTEGER NOT NULL,
     PRIMARY KEY (repo, branch)
   )`,
  // What each turn of a session cost and when, so a day's spending counts only that day's turns.
  // Earlier sessions' totals are kept as one row on the day each session started.
  `CREATE TABLE spend (
     session_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     usd REAL NOT NULL
   );
   CREATE INDEX spend_at ON spend (at);
   CREATE INDEX spend_session ON spend (session_id);
   INSERT INTO spend (session_id, at, usd) SELECT id, created_at, cost_usd FROM sessions WHERE cost_usd > 0`,
  // When the user last opened each session, for the unseen state. Sessions from before count as seen.
  `ALTER TABLE sessions ADD COLUMN seen_at INTEGER;
   UPDATE sessions SET seen_at = updated_at`,
  // Every worktree the app made for a card: when, last used, and whether its work landed. Rows go
  // once the worktree and its branch are gone.
  `CREATE TABLE tracked_worktrees (
     repo TEXT NOT NULL,
     branch TEXT NOT NULL,
     project_id TEXT NOT NULL,
     card_id TEXT,
     card_number INTEGER NOT NULL,
     path TEXT NOT NULL,
     target TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER NOT NULL,
     landed_at INTEGER,
     landed_commit TEXT,
     PRIMARY KEY (repo, branch)
   )`,
  // Cards a supervisor created, and whether the user asked for that work: the supervisor may start
  // only those (see Supervisor). Kept so a restart doesn't make its own cards look like a person's.
  `CREATE TABLE supervisor_cards (
     project_id TEXT NOT NULL,
     card_id TEXT NOT NULL,
     asked INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, card_id)
   )`,
  // The agent CLI each session runs (Claude Code or Codex), and Codex's own id for its thread: a
  // Codex session keeps the app's id, and its thread is resumed by this one.
  `ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude';
   ALTER TABLE sessions ADD COLUMN external_id TEXT`,
];

/** Upgrades the schema to the latest version, or to `to` (for tests of an upgrade). */
export function migrate(db: SqlDatabase, to = MIGRATIONS.length) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = version; v < to; v++) {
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
