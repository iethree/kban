import { describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { KEY_CLOSE_CODE } from "@kban/shared/keys";
import { dayOf } from "@kban/shared/site-stats";
import { LIMITS } from "@kban/shared/types";
import { MAX_IMPORT_FILE_BYTES, PROJECT_FULL } from "../src/project-size";
import { MIGRATIONS, SCHEMA_TOO_NEW, SCHEMA_VERSION, migrate, readSchemaVersion, type Migration } from "../src/schema";
import { FakeProject, installRuntime, type Room } from "./fake-room";
import { memoryStorage } from "./memory-sql";

installRuntime();
// Imported through a variable so tsc doesn't follow it into `cloudflare:workers`, which only the Workers types declare.
const roomModule = "../src/project-room.ts";
const { ProjectRoom } = (await import(roomModule)) as { ProjectRoom: new (ctx: unknown, env: unknown) => Room };

const INIT = { type: "init", title: "Board", color: "#336699", columns: ["Todo", "Done"] };

/** A project with no data yet. */
function blank(): FakeProject {
  const p = new FakeProject(ProjectRoom);
  p.evict();
  return p;
}

/** An open project with two columns and one card, #1 "First" in Todo. */
async function project(): Promise<FakeProject> {
  const p = blank();
  const res = await p.ops([INIT, { type: "addCard", column: "Todo", card: { title: "First" } }]);
  expect(res.status).toBe(200);
  return p;
}

const exported = async (p: FakeProject, key?: string) => (await p.get("export", key)).body.project;
const cardsOf = (project: any): any[] => project.columns.flatMap((c: any) => c.cards);

/** Every row of every table, to check nothing was written. */
function snapshot(db: Database) {
  const tables = db.query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).all()]));
}

describe("HTTP ops", () => {
  test("a project doesn't exist until an init op makes it", async () => {
    const p = blank();
    expect((await p.get("export")).status).toBe(404);
    expect((await p.ops({ type: "addColumn", name: "Later" })).status).toBe(404);

    const res = await p.ops({ ops: [INIT, { type: "addCard", column: "todo", card: { title: "First", labels: "bug, UI" } }] });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.url).toStartWith(`${p.origin}/`);
    expect(res.body.results.map((r: any) => [r.type, r.changed])).toEqual([
      ["init", true],
      ["addCard", true],
    ]);
    expect(res.body.results[1].number).toBe(1);

    const project = await exported(p);
    expect(project.title).toBe("Board");
    expect(project.columns.map((c: any) => c.name)).toEqual(["Todo", "Done"]);
    expect(cardsOf(project)).toMatchObject([{ title: "First", number: 1, labels: ["bug", "UI"] }]);
  });

  test("cards can be named by number, and an unknown number or column is refused", async () => {
    const p = await project();
    const moved = await p.ops({ type: "moveCard", id: "#1", column: "Done", index: 0 });
    expect(moved.status).toBe(200);
    expect((await exported(p)).columns[1].cards[0].title).toBe("First");

    expect((await p.ops({ type: "updateCard", id: 9, patch: { title: "x" } })).body.error).toBe("ops[0]: no card #9");
    expect((await p.ops({ type: "addCard", column: "Nope", card: { title: "x" } })).body.error).toBe('ops[0]: no column named "Nope"');
  });

  test("a batch is checked whole before any of it applies", async () => {
    const p = await project();
    const res = await p.ops([{ type: "addCard", column: "Todo", card: { title: "Second" } }, { type: "flyAway" }]);
    expect(res.status).toBe(400);
    expect(res.body.error).toStartWith("ops[1] is not a valid op");
    expect(cardsOf(await exported(p))).toHaveLength(1);

    expect((await p.ops([])).status).toBe(400);
    expect((await p.ops(Array.from({ length: 101 }, () => ({ type: "updateProject", title: "x" })))).status).toBe(400);
    expect((await p.request("POST", "ops", { body: "{not json" })).status).toBe(400);
  });

  test("claiming a card someone else holds is a conflict unless forced", async () => {
    const p = await project();
    expect((await p.ops({ type: "claimCard", id: 1, assignee: "alice" })).status).toBe(200);
    const taken = await p.ops({ type: "claimCard", id: 1, assignee: "bob" });
    expect(taken.status).toBe(409);
    expect(taken.body.conflict).toEqual({ card: 1, assignee: "alice" });
    expect((await p.ops({ type: "claimCard", id: 1, assignee: "bob", force: true })).status).toBe(200);
    expect(cardsOf(await exported(p))[0].assignee).toBe("bob");
  });

  test("edits are stored, so a rebuilt room has them", async () => {
    const p = await project();
    const { body } = await p.ops({ type: "updateProject", title: "Renamed" });
    p.evict();
    expect((await exported(p)).title).toBe("Renamed");
    // The version carries on from where it was, so clients can tell they're up to date.
    const ws = await p.connect();
    expect(ws.of("init")[0]!.version).toBe(body.version);
  });

  test("edits are recorded in the activity feed, newest first", async () => {
    const p = await project();
    await p.ops({ type: "addColumn", name: "Review" });
    const { status, body } = await p.get("activity");
    expect(status).toBe(200);
    expect(body.entries[0]).toMatchObject({ user: "agent" });
    expect(body.entries.length).toBeGreaterThan(0);
    expect(body.entries.map((e: any) => e.seq)).toEqual([...body.entries.map((e: any) => e.seq)].sort((a: number, b: number) => b - a));
  });

  test("documents and llms.txt are served as Markdown", async () => {
    const p = await project();
    const { body } = await p.ops({ type: "addDocument", document: { title: "Plan", body: "Step one" } });
    const doc = await p.request("GET", "documents", { item: body.results[0].id });
    expect(doc.headers.get("Content-Type")).toStartWith("text/markdown");
    expect(await doc.text()).toContain("Step one");
    expect((await p.request("GET", "documents", { item: "missing" })).status).toBe(404);
    expect(await (await p.request("GET", "llms.txt")).text()).toContain("Board");
  });
});

describe("sockets", () => {
  test("a browser gets the project, and everyone else sees its edits", async () => {
    const p = await project();
    const a = await p.connect();
    const init = a.of("init")[0]!;
    expect(init.doc.title).toBe("Board");
    expect(init.peers).toBe(1);
    expect(init.readOnly).toBeUndefined();

    const b = await p.connect();
    expect(a.of("presence").at(-1)!.peers).toBe(2);

    const column = init.doc.columns[0]!.id;
    await p.send(a, { t: "op", opId: "a-1", op: { type: "renameColumn", id: column, name: "Backlog" } });
    for (const ws of [a, b]) {
      expect(ws.of("op").at(-1)).toMatchObject({ opId: "a-1", op: { type: "renameColumn", name: "Backlog" } });
      expect(ws.of("activity").at(-1)!.entries[0]).toMatchObject({ user: "user" });
    }
    expect((await exported(p)).columns[0].name).toBe("Backlog");

    await p.room.webSocketClose(b, 1000, "bye");
    expect(a.of("presence").at(-1)!.peers).toBe(1);
  });

  test("invalid ops and ops that change nothing are acked so the sender drops them", async () => {
    const p = await project();
    const ws = await p.connect();
    await p.send(ws, { t: "op", opId: "bad", op: { type: "flyAway" } as never });
    await p.room.webSocketMessage(ws, "{not json");
    await p.send(ws, { t: "op", opId: "same", op: { type: "updateProject", title: "Board" } });
    expect(ws.of("ack").map((m) => m.opId)).toEqual(["bad", "same"]);
    expect(ws.of("op")).toHaveLength(0);
  });

  test("an op resent after a reconnect is acked but not applied again, even after eviction", async () => {
    const p = await project();
    const id = Object.keys((await p.connect()).of("init")[0]!.doc.cards)[0]!;
    const append = { t: "op", opId: "note-1", op: { type: "appendToCard", id, text: "Called the customer." } } as const;

    const first = await p.connect();
    await p.send(first, append);
    expect(first.of("op")).toHaveLength(1);

    // The echo was lost: the browser reconnects, perhaps to a rebuilt room, and resends.
    p.evict();
    const again = await p.connect();
    await p.send(again, append);
    expect(again.of("ack")).toEqual([{ t: "ack", opId: "note-1" }]);
    expect(again.of("op")).toHaveLength(0);
    expect(cardsOf(await exported(p))[0].description.match(/Called the customer\./g)).toHaveLength(1);
  });
});

describe("project size limit", () => {
  const big = "x".repeat(LIMITS.description);

  /** A project a little under the size limit, made by importing it. */
  async function nearlyFull(): Promise<FakeProject> {
    const p = blank();
    const cards = Array.from({ length: Math.floor(LIMITS.projectBytes / (LIMITS.description + 200)) - 5 }, (_, i) => ({
      title: `Card ${i}`,
      description: big,
    }));
    const res = await p.request("POST", "import", { body: { project: { title: "Big", columns: [{ name: "Todo", cards }] } } });
    expect(res.status).toBe(200);
    return p;
  }

  test("a batch that would grow the project past the limit is refused whole", async () => {
    const p = await nearlyFull();
    const before = cardsOf(await exported(p)).length;
    const res = await p.ops(Array.from({ length: 20 }, () => ({ type: "addCard", column: "Todo", card: { title: "More", description: big } })));
    expect(res.status).toBe(413);
    expect(res.body.code).toBe(PROJECT_FULL);
    expect(res.body.error).toMatch(/^ops\[\d+\]: This project is full/);
    expect(cardsOf(await exported(p))).toHaveLength(before);

    // Edits that shrink it still go through.
    expect((await p.ops({ type: "deleteCard", id: 1 })).status).toBe(200);
  });

  test("a socket edit that would overfill the project is acked with the reason", async () => {
    const p = await nearlyFull();
    const ws = await p.connect();
    const column = ws.of("init")[0]!.doc.columns[0]!.id;
    for (let i = 0; i < 20; i++) {
      const card = { id: `more-${i}`, title: "More", description: big, priority: "none", size: "none", assignee: "" } as const;
      await p.send(ws, { t: "op", opId: `grow-${i}`, op: { type: "addCard", columnId: column, card } });
    }
    const refused = ws.of("ack").find((m) => m.code === PROJECT_FULL);
    expect(refused?.error).toStartWith("This project is full");
  });

  test("an import that would make the project too big is refused", async () => {
    const p = await project();
    const cards = Array.from({ length: Math.ceil(LIMITS.projectBytes / LIMITS.description) + 10 }, () => ({ title: "x", description: big }));
    const res = await p.request("POST", "import", { body: { project: { title: "Huge", columns: [{ name: "Todo", cards }] } } });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe(PROJECT_FULL);
    expect((await exported(p)).title).toBe("Board");
    expect((await p.get("backups")).body.backups).toEqual([]);
  });
});

describe("keys and read-only access", () => {
  async function protectedProject() {
    const p = await project();
    const res = await p.request("POST", "keys");
    expect(res.status).toBe(201);
    const { key, id } = (await res.json()) as { key: string; id: string };
    return { p, key, id };
  }

  test("adding the first key protects the project and disconnects everyone", async () => {
    const p = await project();
    const ws = await p.connect();
    const { key } = (await (await p.request("POST", "keys")).json()) as { key: string };
    expect(ws.closed).toEqual({ code: KEY_CLOSE_CODE, reason: "required" });

    expect((await p.get("export")).body.code).toBe("key_required");
    expect((await p.get("export", "ZZZZZZZZZZZZZZZZ")).body.code).toBe("key_invalid");
    expect((await p.get("export", "not a key")).body.code).toBe("key_invalid");
    expect((await p.get("export", key)).status).toBe(200);
    const bearer = await p.request("GET", "export", { headers: { Authorization: `Bearer ${key}` } });
    expect(bearer.status).toBe(200);
    // Refused writes still read the body through.
    expect((await p.request("POST", "ops", { body: { type: "updateProject", title: "x" } })).status).toBe(401);

    const keys = (await p.get("keys", key)).body.keys;
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ hint: key.slice(0, 4), current: true });
  });

  test("keys can only be added to a project that exists", async () => {
    expect((await blank().request("POST", "keys")).status).toBe(404);
  });

  test("a socket on a protected project waits for its key", async () => {
    const { p, key } = await protectedProject();
    const ws = await p.connect();
    expect(ws.sent).toEqual([]);
    // Ops before the key are ignored.
    await p.send(ws, { t: "op", opId: "early", op: { type: "updateProject", title: "Sneaky" } });
    expect(ws.sent).toEqual([]);

    const wrong = await p.connect();
    await p.send(wrong, { t: "auth", key: "ZZZZZZZZZZZZZZZZ" });
    expect(wrong.closed).toEqual({ code: KEY_CLOSE_CODE, reason: "invalid" });

    await p.send(ws, { t: "auth", key });
    expect(ws.of("init")[0]!.doc.title).toBe("Board");
    await p.send(ws, { t: "op", opId: "ok", op: { type: "updateProject", title: "Keyed" } });
    expect((await exported(p, key)).title).toBe("Keyed");
  });

  test("a key can't revoke itself; revoking another disconnects whoever used it", async () => {
    const { p, key: a, id: aId } = await protectedProject();
    const second = (await (await p.request("POST", "keys", { key: a })).json()) as { key: string; id: string };
    const ws = await p.connect();
    await p.send(ws, { t: "auth", key: second.key });
    expect(ws.of("init")).toHaveLength(1);

    expect((await p.request("DELETE", "keys", { key: second.key, item: second.id })).status).toBe(409);
    expect((await p.request("DELETE", "keys", { key: a })).status).toBe(400);
    expect((await p.request("DELETE", "keys", { key: a, item: "nope" })).status).toBe(404);

    const res = await p.request("DELETE", "keys", { key: a, item: second.id });
    expect(await res.json()).toEqual({ ok: true, revoked: second.id });
    expect(ws.closed).toEqual({ code: KEY_CLOSE_CODE, reason: "invalid" });
    expect((await p.get("export", second.key)).body.code).toBe("key_invalid");
    expect((await p.get("keys", a)).body.keys.map((k: any) => k.id)).toEqual([aId]);
  });

  test("access can only be limited once the project has a key", async () => {
    const p = await project();
    expect((await p.request("PUT", "access", { body: { publicAccess: "read" } })).status).toBe(400);
    expect((await p.get("access")).body).toEqual({ protected: false, publicAccess: "none" });
  });

  test("with public read access, people without a key can look but not change anything", async () => {
    const { p, key } = await protectedProject();
    expect((await p.request("PUT", "access", { key, body: { publicAccess: "sometimes" } })).status).toBe(400);
    expect((await p.request("PUT", "access", { key, body: { publicAccess: "read" } })).status).toBe(200);
    expect((await p.get("access")).body).toEqual({ protected: true, publicAccess: "read" });

    expect((await p.get("export")).status).toBe(200);
    expect((await p.get("activity")).status).toBe(200);
    expect(await (await p.request("GET", "llms.txt")).text()).toContain("read-only");
    for (const [method, action, body] of [
      ["POST", "ops", { type: "updateProject", title: "x" }],
      ["POST", "import", { project: { title: "x", columns: [] } }],
      ["GET", "keys", undefined],
      ["POST", "keys", undefined],
      ["GET", "backups", undefined],
      ["PUT", "access", { publicAccess: "none" }],
    ] as const) {
      const res = await p.request(method, action, { body });
      expect([action, res.status, ((await res.json()) as any).code]).toEqual([action, 403, "read_only"]);
    }

    const viewer = await p.connect();
    await p.send(viewer, { t: "auth", key: null });
    expect(viewer.of("init")[0]!.readOnly).toBe(true);
    await p.send(viewer, { t: "op", opId: "v-1", op: { type: "updateProject", title: "Defaced" } });
    expect(viewer.of("ack")).toEqual([{ t: "ack", opId: "v-1" }]);
    expect((await exported(p)).title).toBe("Board");

    // Turning public access off disconnects viewers, but not those with a key.
    const member = await p.connect();
    await p.send(member, { t: "auth", key });
    await p.request("PUT", "access", { key, body: { publicAccess: "none" } });
    expect(viewer.closed).toEqual({ code: KEY_CLOSE_CODE, reason: "required" });
    expect(member.closed).toBeNull();
    expect((await p.get("export")).status).toBe(401);
  });
});

describe("import, export and backups", () => {
  const file = (title: string) => ({ project: { title, columns: [{ name: "Inbox", cards: [{ title: "Imported", number: 7 }] }] } });

  test("an import replaces the project, and the project it replaced can be restored", async () => {
    const p = await project();
    const original = await exported(p);
    const ws = await p.connect();

    const res = await p.request("POST", "import", { body: file("New"), headers: { "X-Kban-Actor": "user" } });
    expect(await res.json()).toEqual({ ok: true, backup: 1 });
    const imported = await exported(p);
    expect(imported.title).toBe("New");
    expect(cardsOf(imported)).toMatchObject([{ title: "Imported", number: 7 }]);
    // The project keeps when it was first made.
    expect(imported.createdAt).toBe(original.createdAt);
    expect(ws.of("reset")[0]!.doc.title).toBe("New");

    const list = (await p.get("backups")).body.backups;
    expect(list).toMatchObject([{ id: 1, reason: "import", by: "user", title: "Board", cards: 1, url: `${p.url("backups")}/1` }]);
    const backup = await p.get("backups", undefined, "1");
    expect(backup.body.project).toEqual(original);

    const restore = await p.request("POST", "backups", { item: "1" });
    expect(await restore.json()).toEqual({ ok: true, backup: 2 });
    expect((await exported(p)).title).toBe("Board");
    expect((await p.get("backups")).body.backups.map((b: any) => [b.id, b.reason, b.by, b.title])).toEqual([
      [2, "restore", "agent", "New"],
      [1, "import", "user", "Board"],
    ]);
    expect((await p.get("backups", undefined, "99")).status).toBe(404);
    expect((await p.get("backups", undefined, "1e3")).status).toBe(404);
  });

  test("importing into a new project makes it, with nothing to back up", async () => {
    const p = blank();
    expect(await (await p.request("POST", "import", { body: file("Fresh") })).json()).toEqual({ ok: true });
    expect((await exported(p)).title).toBe("Fresh");
  });

  test("a file that isn't a project is refused and changes nothing", async () => {
    const p = await project();
    expect((await p.request("POST", "import", { body: "{oops" })).status).toBe(400);
    const res = await p.request("POST", "import", { body: { title: "No columns" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain("columns");
    expect((await exported(p)).title).toBe("Board");
  });

  test("an import is measured as it streams, so a chunked upload can't pass the limit", async () => {
    const p = await project();
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_IMPORT_FILE_BYTES + chunk.byteLength) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const res = await p.request("POST", "import", { body });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error).toContain("too large to import");
    expect((await exported(p)).title).toBe("Board");
    expect((await p.get("backups")).body.backups).toEqual([]);
  });
});

describe("usage stats", () => {
  const today = () => dayOf(Date.now());

  test("requests and edits are counted, and an alarm reports them with the project's size", async () => {
    const p = await project(); // 1 request: init and addCard, both the agent's
    expect(p.alarm).toBeGreaterThan(Date.now());
    const ws = await p.connect(); // 1 request
    const column = ws.of("init")[0]!.doc.columns[0]!.id;
    await p.send(ws, { t: "op", opId: "u", op: { type: "renameColumn", id: column, name: "Now" } }); // 1 request, the user's

    await p.room.alarm();
    expect(p.stats.reports).toHaveLength(1);
    expect(p.stats.reports[0]).toMatchObject({
      id: `do-${p.id}`,
      initialized: true,
      cards: 1,
      documents: 0,
      protected: false,
      days: { [today()]: { user: 1, agent: 2, requests: 3 } },
    });
    expect(p.stats.reports[0]!.bytes).toBeGreaterThan(0);
    expect(p.meta("stats_pending")).toBeUndefined();

    // Nothing pending: the next alarm sends nothing.
    await p.room.alarm();
    expect(p.stats.reports).toHaveLength(1);
  });

  test("counts survive eviction, and a failed report is put back and tried again", async () => {
    const p = await project();
    p.evict();
    await p.get("export");
    p.stats.failing = true;
    p.alarm = null;
    await p.room.alarm();
    expect(p.alarm).toBeGreaterThan(Date.now());
    expect(JSON.parse(p.meta("stats_pending")!)).toEqual({ [today()]: { user: 0, agent: 2, requests: 2 } });

    p.stats.failing = false;
    p.evict();
    await p.room.alarm();
    expect(p.stats.reports.map((r) => r.days)).toEqual([{ [today()]: { user: 0, agent: 2, requests: 2 } }]);
  });

  test("requests for a project that doesn't exist store nothing and aren't counted", async () => {
    const p = blank();
    const asks: [string, string, string?, unknown?][] = [
      ["GET", ""],
      ["GET", "export"],
      ["HEAD", "export"],
      ["GET", "llms.txt"],
      ["GET", "documents", "abc"],
      ["GET", "activity"],
      ["GET", "keys"],
      ["POST", "keys"],
      ["DELETE", "keys", "abc"],
      ["GET", "access"],
      ["PUT", "access", undefined, { publicAccess: "read" }],
      ["GET", "backups"],
      ["GET", "backups", "1"],
      ["POST", "backups", "1"],
      ["POST", "media", undefined, "x"],
      ["POST", "ops", undefined, { type: "addColumn", name: "Later" }],
      ["POST", "ops", undefined, { type: "init" }],
      ["POST", "import", undefined, "not json"],
    ];
    const statuses: Record<string, number> = {};
    for (const [i, [method, action, item, body]] of asks.entries()) {
      statuses[`${i} ${method} ${action}${item ? `/${item}` : ""}`] = (await p.request(method, action, { item, body })).status;
    }
    expect(statuses).toEqual({
      "0 GET ": 404,
      "1 GET export": 404,
      "2 HEAD export": 404,
      "3 GET llms.txt": 200,
      "4 GET documents/abc": 404,
      "5 GET activity": 404,
      "6 GET keys": 200,
      "7 POST keys": 404,
      "8 DELETE keys/abc": 404,
      "9 GET access": 200,
      "10 PUT access": 400,
      "11 GET backups": 200,
      "12 GET backups/1": 404,
      "13 POST backups/1": 404,
      "14 POST media": 404,
      "15 POST ops": 404,
      "16 POST ops": 400,
      "17 POST import": 400,
    });
    expect((await p.get("keys")).body).toEqual({ keys: [] });
    expect((await p.get("access")).body).toEqual({ protected: false, publicAccess: "none" });
    expect((await p.get("backups")).body).toEqual({ backups: [] });

    // A browser opening a new project gets an empty one, and an edit that isn't an init changes nothing.
    const ws = await p.connect();
    expect(ws.of("init")[0]!.doc.initialized).toBe(false);
    await p.send(ws, { t: "op", opId: "early", op: { type: "addColumn", id: "c", name: "Later" } });
    expect(ws.of("ack")).toEqual([{ t: "ack", opId: "early" }]);

    p.evict();
    await p.room.alarm();
    expect(snapshot(p.db)).toEqual({});
    expect(p.alarm).toBeNull();
    expect(p.stats.reports).toEqual([]);
  });

  test("a browser can make a project over its socket", async () => {
    const p = blank();
    const ws = await p.connect();
    await p.send(ws, { t: "op", opId: "make", op: { type: "init", title: "Fresh", description: "", columns: [{ id: "c", name: "Todo" }] } });
    expect(ws.of("op").map((m) => m.opId)).toEqual(["make"]);
    expect(p.meta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect((await exported(p)).title).toBe("Fresh");

    // Its id was stored, so a resend after a reconnect isn't applied again.
    p.evict();
    await p.send(ws, { t: "op", opId: "make", op: { type: "init", title: "Fresh", description: "", columns: [{ id: "c", name: "Todo" }] } });
    expect(ws.of("ack")).toEqual([{ t: "ack", opId: "make" }]);
    await p.room.alarm();
    expect(p.stats.reports[0]!.days).toEqual({ [today()]: { user: 1, agent: 0, requests: 2 } });
  });

  test("request counts are written to storage now and then, not on every request; edits write them at once", async () => {
    const start = Date.now();
    try {
      const p = await project();
      const saved = () => JSON.parse(p.meta("stats_pending")!)[today()];
      expect(saved()).toEqual({ user: 0, agent: 2, requests: 1 });

      for (let i = 0; i < 5; i++) await p.get("export");
      expect(saved().requests).toBe(1);

      // An edit saves the counts with it, its own request included.
      await p.ops({ type: "updateProject", title: "Renamed" });
      expect(saved()).toEqual({ user: 0, agent: 3, requests: 7 });

      await p.get("export");
      expect(saved().requests).toBe(7);
      setSystemTime(start + 31_000);
      await p.get("export");
      expect(saved().requests).toBe(9);

      await p.room.alarm();
      expect(p.stats.reports.map((r) => r.days[today()])).toEqual([{ user: 0, agent: 3, requests: 9 }]);
    } finally {
      setSystemTime();
    }
  });
});

describe("schema version", () => {
  test("migrations are numbered in order and the last is the current version", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });

  test("a new project's storage is stamped with the current version", async () => {
    const p = await project();
    expect(p.meta("schema_version")).toBe(String(SCHEMA_VERSION));
  });

  /** Storage as an older build left it: no schema version, some tables missing, cards without numbers. */
  function legacyDb(): Database {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    db.run(`CREATE TABLE cards (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    const project = {
      initialized: true,
      title: "Old",
      description: "",
      columns: [{ id: "col", name: "Todo", cardIds: ["b", "a"] }],
      createdAt: 1,
      updatedAt: 1,
    };
    db.run(`INSERT INTO meta (key, value) VALUES ('project', ?), ('version', '12')`, [JSON.stringify(project)]);
    for (const id of ["a", "b"]) {
      const card = { id, title: id.toUpperCase(), description: "", priority: "none", size: "none", createdAt: 1, updatedAt: 1 };
      db.run(`INSERT INTO cards (id, data) VALUES (?, ?)`, [id, JSON.stringify(card)]);
    }
    return db;
  }

  test("storage from before schema versions is migrated, and the fixes are stored", async () => {
    const p = new FakeProject(ProjectRoom);
    const legacy = legacyDb();
    // Swap in the old storage before the room is first built.
    (p as { db: Database }).db = legacy;
    p.evict();
    expect(p.meta("schema_version")).toBe(String(SCHEMA_VERSION));

    // Numbered in board order, persisted rather than worked out again on each load.
    const stored = Object.fromEntries(
      (legacy.query(`SELECT id, data FROM cards`).all() as { id: string; data: string }[]).map((r) => [r.id, JSON.parse(r.data)]),
    );
    expect([stored.b.number, stored.a.number, stored.a.assignee]).toEqual([1, 2, ""]);
    expect(JSON.parse(p.meta("project")!)).toMatchObject({ nextCardNumber: 3, documentIds: [] });

    const project = await exported(p);
    expect(cardsOf(project).map((c: any) => [c.title, c.number])).toEqual([
      ["B", 1],
      ["A", 2],
    ]);
    // Tables the old build didn't have work now: keys, op ids, backups, activity.
    expect((await p.request("POST", "keys")).status).toBe(201);
    const ws = await p.connect();
    expect(ws.sent).toEqual([]);
    expect(p.meta("version")).toBe("12");
  });

  test("migrating again changes nothing", () => {
    const db = legacyDb();
    const storage = memoryStorage(db);
    expect(migrate(storage)).toEqual({ ok: true, from: 0, to: SCHEMA_VERSION });
    const once = snapshot(db);
    expect(migrate(storage)).toEqual({ ok: true, from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    expect(snapshot(db)).toEqual(once);
    // Even if the version were lost, running every migration again is harmless.
    db.run(`DELETE FROM meta WHERE key = 'schema_version'`);
    migrate(storage);
    expect(snapshot(db)).toEqual(once);
  });

  test("a migration that fails leaves storage at the version before it", () => {
    const db = new Database(":memory:");
    const storage = memoryStorage(db);
    const second: Migration = {
      version: 2,
      description: "half done",
      up(sql) {
        sql.exec(`CREATE TABLE extra (id TEXT)`);
        throw new Error("boom");
      },
    };
    const first: Migration = { version: 1, description: "base", up: (sql) => void sql.exec(`CREATE TABLE base (id TEXT)`) };
    expect(() => migrate(storage, [first, second])).toThrow("boom");
    expect(readSchemaVersion(storage.sql)).toBe(1);
    expect(Object.keys(snapshot(db))).toEqual(["base", "meta"]);

    const fixed = { ...second, up: (sql: Parameters<Migration["up"]>[0]) => void sql.exec(`CREATE TABLE extra (id TEXT)`) };
    expect(migrate(storage, [first, fixed])).toEqual({ ok: true, from: 1, to: 2 });
  });

  for (const [label, version] of [
    ["a newer build", String(SCHEMA_VERSION + 1)],
    ["an unreadable version", "two"],
  ] as const) {
    test(`storage from ${label} is refused and left untouched`, async () => {
      const p = await project();
      const ws = await p.connect();
      p.db.run(`UPDATE meta SET value = ? WHERE key = 'schema_version'`, [version]);
      p.db.run(`DELETE FROM meta WHERE key = 'stats_pending'`);
      const before = snapshot(p.db);
      p.evict();

      for (const [method, action] of [
        ["GET", "export"],
        ["POST", "ops"],
        ["POST", "import"],
        ["GET", "ws"],
      ] as const) {
        const res = await p.request(method, action, { body: method === "POST" ? { type: "updateProject", title: "x" } : undefined });
        expect([action, res.status, ((await res.json()) as any).code]).toEqual([action, 503, SCHEMA_TOO_NEW]);
      }
      await p.send(ws, { t: "op", opId: "late", op: { type: "updateProject", title: "x" } });
      expect(ws.closed).toEqual({ code: 1013, reason: SCHEMA_TOO_NEW });

      p.alarm = null;
      await p.room.alarm();
      expect(p.alarm).toBeGreaterThan(Date.now());
      expect(p.stats.reports).toEqual([]);
      expect(snapshot(p.db)).toEqual(before);
    });
  }
});
