import { Database } from "bun:sqlite";
import { migrate, type Storage } from "../src/schema";
import type { Sql } from "../src/stats-store";

/** bun:sqlite behind the slice of a Durable Object's SqlStorage the stores use. */
export function memorySql(db = new Database(":memory:")): Sql {
  return {
    exec: (query, ...bindings) => {
      const rows = db.query(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

/** bun:sqlite behind the slice of a Durable Object's storage that migrations use. */
export function memoryStorage(db = new Database(":memory:")): Storage {
  return { sql: memorySql(db), transactionSync: (fn) => db.transaction(fn)() };
}

/** memorySql with a ProjectRoom's tables made, as they are once its migrations have run. */
export function migratedSql(db = new Database(":memory:")): Sql {
  const storage = memoryStorage(db);
  migrate(storage);
  return storage.sql;
}
