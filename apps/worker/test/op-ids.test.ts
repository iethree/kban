import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { KEEP_OP_IDS, OP_ID_TTL_MS, OpIds } from "../src/op-ids";
import type { Sql } from "../src/stats-store";

/** bun:sqlite behind the slice of a Durable Object's SqlStorage the store uses. */
function memorySql(db = new Database(":memory:")): Sql {
  return {
    exec: (query, ...bindings) => {
      const rows = db.query(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

const count = (db: Database) => (db.query(`SELECT COUNT(*) AS n FROM op_ids`).get() as { n: number }).n;

test("takes an op id once and turns down a repeat", () => {
  const ids = new OpIds(memorySql());
  expect(ids.claim("a")).toBe(true);
  expect(ids.claim("b")).toBe(true);
  expect(ids.claim("a")).toBe(false);
  expect(ids.claim("b")).toBe(false);
});

test("remembers op ids after the Durable Object is evicted and rebuilt", () => {
  const db = new Database(":memory:");
  expect(new OpIds(memorySql(db)).claim("a")).toBe(true);
  // A fresh object on the same storage, as after eviction.
  expect(new OpIds(memorySql(db)).claim("a")).toBe(false);
});

test("keeps only a bounded window of recent op ids", () => {
  const db = new Database(":memory:");
  const ids = new OpIds(memorySql(db));
  const now = Date.now();
  const total = KEEP_OP_IDS + 1_000;
  for (let i = 0; i < total; i++) ids.claim(`op${i}`, now);
  expect(count(db)).toBeLessThanOrEqual(KEEP_OP_IDS + 100);
  // The newest are still known; the oldest have been forgotten.
  expect(ids.claim(`op${total - 1}`, now)).toBe(false);
  expect(ids.claim(`op${total - KEEP_OP_IDS}`, now)).toBe(false);
  expect(ids.claim("op0", now)).toBe(true);
});

test("forgets op ids older than the TTL", () => {
  const db = new Database(":memory:");
  const ids = new OpIds(memorySql(db));
  const then = Date.now();
  ids.claim("old", then);
  const later = then + OP_ID_TTL_MS + 1;
  // Pruning runs every 100 new ids.
  for (let i = 0; i < 100; i++) ids.claim(`new${i}`, later);
  expect(count(db)).toBe(100);
  expect(ids.claim("old", later)).toBe(true);
});
