import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionState } from "@kban/client/connection";
import { KEY_CLOSE_CODE } from "@kban/shared/keys";
import { emptyDoc } from "@kban/shared/reducer";
import type { ClientMessage, Doc, ServerMessage } from "@kban/shared/types";
import { BoardSync, projectGet, projectUpload } from "../src/main/board-sync";
import { migrate } from "../src/main/db";
import { ProjectRegistry, type Sealer } from "../src/main/registry";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const KEY = "Abcdefgh12345678";
const ID = "4vJ9wFhbYxj5kq5ZbnUkT1";

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  sent: ClientMessage[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    if (data !== "ping") this.sent.push(JSON.parse(data));
  }
  close() {
    this.serverClose(1000, "");
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(msg: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number, reason: string) {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const sealer: Sealer = { open: async (b) => new TextDecoder().decode(b) };
let repos: string[] = [];

/** A project whose repository's .kban file holds `key`. */
async function setup(key: string | null = KEY) {
  FakeSocket.all = [];
  const repo = mkdtempSync(join(tmpdir(), "kban-board-sync-"));
  repos.push(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `https://kban.test/p/old-name/${ID}`, ...(key ? { key } : {}) }));
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(ID, "https://kban.test", "Old name", repo, null, 0);
  const registry = new ProjectRegistry(db, sealer, "https://kban.test");
  const states: ConnectionState[] = [];
  let renamed = 0;
  const sync = new BoardSync(
    registry,
    { state: (_, s) => states.push(s), activity: () => {}, projectsChanged: () => renamed++ },
    FakeSocket as unknown as typeof WebSocket,
  );
  return { sync, registry, states, renamed: () => renamed, socket: () => FakeSocket.all.at(-1)! };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function board(title: string): Doc {
  return { ...emptyDoc(), initialized: true, title, columns: [{ id: "c1", name: "Todo", cardIds: [] }] } as Doc;
}

let syncs: BoardSync[] = [];
afterEach(() => {
  for (const s of syncs) s.closeAll();
  syncs = [];
  for (const repo of repos) rmSync(repo, { recursive: true, force: true });
  repos = [];
});

test("connects once per project with the stored key, and pushes coalesced state", async () => {
  const { sync, states, socket, registry, renamed } = await setup();
  syncs.push(sync);
  expect(sync.open(ID).status).toBe("connecting");
  sync.open(ID);
  expect(FakeSocket.all).toHaveLength(1);
  expect(socket().url).toBe(`wss://kban.test/api/p/${ID}/ws`);

  const statuses: string[] = [];
  sync.onStatus((_, status) => statuses.push(status));
  socket().open();
  expect(socket().sent[0]).toEqual({ t: "auth", key: KEY });
  socket().receive({ t: "init", doc: board("New name"), version: 1, peers: 2 });
  await tick();
  expect(states.at(-1)).toMatchObject({ status: "open", peers: 2, doc: { title: "New name" } });
  expect(statuses).toEqual(["open"]);
  // The board's title is kept in the project list.
  expect(registry.get(ID)!.title).toBe("New name");
  expect(renamed()).toBe(1);

  const before = states.length;
  sync.dispatch(ID, { type: "updateProject", title: "A" });
  sync.dispatch(ID, { type: "updateProject", title: "B" });
  await tick();
  expect(states.length).toBe(before + 1);
  expect(states.at(-1)!.doc!.title).toBe("B");
  expect(socket().sent.filter((m) => m.t === "op")).toHaveLength(2);

  const docs: string[] = [];
  sync.onDoc((projectId, doc) => docs.push(`${projectId}:${doc.title}`));
  sync.dispatch(ID, { type: "updateProject", title: "C" });
  sync.dispatch(ID, { type: "updateProject", title: "D" });
  await tick();
  expect(docs).toEqual([`${ID}:D`]);

  socket().serverClose(1006, "");
  expect(statuses).toEqual(["open", "offline"]);
  expect(sync.status(ID)).toBe("offline");
});

test("a rejected key is forgotten, and a new one reconnects", async () => {
  const { sync, registry, socket } = await setup();
  syncs.push(sync);
  sync.open(ID);
  socket().open();
  socket().serverClose(KEY_CLOSE_CODE, "invalid");
  expect(registry.key(ID)).toBeNull();
  // It tries again without a key, in case the board is readable by anyone; this one isn't.
  socket().open();
  expect(socket().sent[0]).toEqual({ t: "auth", key: null });
  socket().serverClose(KEY_CLOSE_CODE, "required");
  expect(sync.status(ID)).toBe("locked");

  const other = "Zyxwvuts98765432";
  sync.setKey(ID, other);
  expect(registry.key(ID)).toBe(other);
  socket().open();
  expect(socket().sent[0]).toEqual({ t: "auth", key: other });
});

test("close stops the connection and its updates", async () => {
  const { sync, states, socket } = await setup();
  sync.open(ID);
  sync.close(ID);
  const count = states.length;
  socket().open();
  await tick();
  expect(states.length).toBe(count);
  expect(sync.status(ID)).toBeNull();
});

test("projectGet sends the key and only allows API paths", async () => {
  const { registry } = await setup();
  const realFetch = globalThis.fetch;
  const seen: { url: string; key: string | null }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, key: new Headers(init?.headers).get("X-Kban-Key") });
    return Response.json({ entries: [], more: false });
  }) as typeof fetch;
  try {
    expect(await projectGet(registry, ID, "/activity?limit=50")).toEqual({ status: 200, body: '{"entries":[],"more":false}' });
    expect(seen).toEqual([{ url: `https://kban.test/api/p/${ID}/activity?limit=50`, key: KEY }]);
    expect((await projectGet(registry, ID, "/../../other")).status).toBe(400);
    // fetch() would resolve encoded dot segments too, out of the project's API.
    expect((await projectGet(registry, ID, "/%2e%2e/%2E%2e/other")).status).toBe(400);
    expect((await projectGet(registry, ID, "@evil.test/x")).status).toBe(400);
    expect((await projectGet(registry, "nope", "/activity")).status).toBe(404);
    expect(seen).toHaveLength(1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("projectUpload posts the file with the project's key", async () => {
  const { registry } = await setup();
  const realFetch = globalThis.fetch;
  const seen: { url: string; method?: string; headers: Headers; body: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method, headers: new Headers(init?.headers), body: new TextDecoder().decode(init?.body as Uint8Array) });
    return Response.json({ ok: true, url: "https://kban.test/media/x.png" }, { status: 201 });
  }) as typeof fetch;
  try {
    const data = new TextEncoder().encode("png bytes") as Uint8Array<ArrayBuffer>;
    const res = await projectUpload(registry, ID, { name: "shot 1.png", type: "image/png", data });
    expect(res.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://kban.test/api/p/${ID}/media`);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers.get("X-Kban-Key")).toBe(KEY);
    expect(seen[0]!.headers.get("Content-Type")).toBe("image/png");
    expect(seen[0]!.headers.get("X-Kban-Filename")).toBe("shot%201.png");
    expect(seen[0]!.body).toBe("png bytes");
    expect((await projectUpload(registry, "nope", { name: "a.png", type: "image/png", data })).status).toBe(404);
  } finally {
    globalThis.fetch = realFetch;
  }
});
