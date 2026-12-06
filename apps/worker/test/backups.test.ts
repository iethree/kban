import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { exportDoc, importDoc } from "@kban/shared/validate";
import { Backups, CHUNK_UNITS, KEEP_BACKUPS, splitChunks } from "../src/backups";
import { utf8Bytes } from "../src/project-size";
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

/** Durable Object SQLite refuses rows over 2 MB. */
const MAX_ROW_BYTES = 2 * 1024 * 1024;

function project(title: string, cards = 1, description = ""): Doc {
  const ops: Op[] = [{ type: "init", title, description: "", color: "#000000", columns: [{ id: "c1", name: "Todo" }] }];
  for (let i = 0; i < cards; i++) {
    ops.push({
      type: "addCard",
      columnId: "c1",
      card: { id: `k${i}`, title: `Card ${i}`, description, priority: "none", size: "none", assignee: "" },
    });
  }
  ops.push({ type: "addDocument", document: { id: "d1", title: "Notes", body: "notes 📝" } });
  return ops.reduce((d, op) => applyOp(d, op, 1_000), emptyDoc());
}

test("saves the project as an export file that imports back to the same project", () => {
  const backups = new Backups(memorySql());
  const doc = project("Before", 3, "café ✓");
  const id = backups.save(doc, "import", "agent", 5_000);
  const file = backups.file(id)!;
  expect(JSON.parse(file)).toEqual({ ...exportDoc(doc), exportedAt: expect.any(String) });
  const back = importDoc(JSON.parse(file));
  expect(back.title).toBe("Before");
  expect(back.cards).toEqual(doc.cards);
  expect(back.documents).toEqual(doc.documents);
  expect(backups.list()).toEqual([
    { id, at: 5_000, reason: "import", by: "agent", title: "Before", cards: 3, documents: 1, bytes: utf8Bytes(file) },
  ]);
});

test("lists newest first and keeps only the last few", () => {
  const db = new Database(":memory:");
  const backups = new Backups(memorySql(db));
  const ids: number[] = [];
  for (let i = 0; i < KEEP_BACKUPS + 3; i++) ids.push(backups.save(project(`P${i}`), "import", "user", i));
  const kept = ids.slice(-KEEP_BACKUPS).reverse();
  expect(backups.list().map((b) => b.id)).toEqual(kept);
  expect(backups.list()[0]!.title).toBe(`P${KEEP_BACKUPS + 2}`);
  // Deleted backups lose their contents too.
  expect(backups.file(ids[0]!)).toBeNull();
  const chunks = db.query(`SELECT DISTINCT backup FROM backup_chunks ORDER BY backup DESC`).all() as { backup: number }[];
  expect(chunks.map((r) => r.backup)).toEqual(kept);
});

test("an unknown backup id has no file", () => {
  const backups = new Backups(memorySql());
  expect(backups.file(1)).toBeNull();
  expect(backups.list()).toEqual([]);
});

test("survives the Durable Object being evicted and rebuilt", () => {
  const db = new Database(":memory:");
  const id = new Backups(memorySql(db)).save(project("Kept"), "restore", "user");
  const again = new Backups(memorySql(db));
  expect(again.list()[0]).toMatchObject({ id, reason: "restore", title: "Kept" });
  expect(importDoc(JSON.parse(again.file(id)!)).title).toBe("Kept");
});

test("a project too big for one SQLite row is split into rows that fit, and put back together exactly", () => {
  const db = new Database(":memory:");
  const backups = new Backups(memorySql(db));
  // About 6 MB of mostly 3-byte characters, with 4-byte ones that must not be cut in half.
  const doc = project("Big", 300, "日本語😀".repeat(4_000));
  const id = backups.save(doc, "import", "agent");
  const rows = db.query(`SELECT data FROM backup_chunks WHERE backup = ? ORDER BY part`).all(id) as { data: string }[];
  expect(rows.length).toBeGreaterThan(1);
  for (const row of rows) expect(utf8Bytes(row.data)).toBeLessThan(MAX_ROW_BYTES);
  const file = backups.file(id)!;
  expect(file).toBe(JSON.stringify({ ...exportDoc(doc), exportedAt: JSON.parse(file).exportedAt }));
  expect(importDoc(JSON.parse(file)).cards).toEqual(doc.cards);
});

test("splits text without separating the halves of a surrogate pair", () => {
  const text = "ab😀cd😀😀e";
  for (let size = 1; size <= text.length; size++) {
    const parts = splitChunks(text, size);
    expect(parts.join("")).toBe(text);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(Math.max(size, 2));
      expect(part).toBe(part.toWellFormed());
    }
  }
  expect(splitChunks("")).toEqual([]);
  expect(splitChunks("x".repeat(CHUNK_UNITS + 1)).map((p) => p.length)).toEqual([CHUNK_UNITS, 1]);
});
