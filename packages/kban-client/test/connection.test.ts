import { expect, test } from "bun:test";
import { ProjectConnection } from "../src/connection";
import { emptyDoc } from "@kban/shared/reducer";
import { KEY_CLOSE_CODE } from "@kban/shared/keys";
import type { ClientMessage, Doc, ServerMessage } from "@kban/shared/types";

/** A WebSocket stand-in: tests play the server by calling open(), receive() and serverClose(). */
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

function setup(key: string | null = null) {
  FakeSocket.all = [];
  let saved = key;
  const conn = new ProjectConnection({
    origin: "https://kban.test",
    projectId: "p1",
    getKey: () => saved,
    clearKey: () => {
      saved = null;
    },
    WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  conn.start();
  const socket = () => FakeSocket.all.at(-1)!;
  return { conn, socket, savedKey: () => saved };
}

const doc = (): Doc => ({
  ...emptyDoc(),
  initialized: true,
  title: "Test",
  columns: [{ id: "c1", name: "Todo", cardIds: [] }],
});

const addCard = { type: "addCard", columnId: "c1", card: { id: "k1", title: "One", description: "", priority: "none", size: "none", assignee: "" } } as const;

test("connects to the project's socket and sends the key first, never in the URL", () => {
  const { socket } = setup("secret-key");
  expect(socket().url).toBe("wss://kban.test/api/p/p1/ws");
  socket().open();
  expect(socket().sent[0]).toEqual({ t: "auth", key: "secret-key" });
});

test("shows the server's document after init", () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 3 });
  expect(conn.getState()).toMatchObject({ status: "open", peers: 3, readOnly: false });
  expect(conn.getState().doc?.title).toBe("Test");
});

test("applies edits straight away and drops them once the server confirms", () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 1 });
  conn.dispatch(addCard);
  expect(conn.getState().doc?.cards.k1?.title).toBe("One");
  expect(conn.getState().pendingCount).toBe(1);
  const sent = socket().sent.at(-1) as Extract<ClientMessage, { t: "op" }>;
  socket().receive({ t: "op", opId: sent.opId, op: sent.op, at: Date.now(), version: 2 });
  expect(conn.getState().pendingCount).toBe(0);
  expect(conn.getState().doc?.cards.k1?.title).toBe("One");
});

test("resends unconfirmed edits after reconnecting", async () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 1 });
  conn.dispatch(addCard, "codex");
  const first = socket();
  first.serverClose(1006, "");
  expect(conn.getState().status).toBe("offline");
  await Bun.sleep(450);
  const second = socket();
  expect(second).not.toBe(first);
  second.open();
  second.receive({ t: "init", doc: doc(), version: 1, peers: 1 });
  expect(second.sent.find((m) => m.t === "op")).toMatchObject({ op: addCard, agentName: "codex" });
  conn.close();
});

test("forgets a rejected key and tries again without it", () => {
  const { conn, socket, savedKey } = setup("bad-key");
  socket().open();
  socket().serverClose(KEY_CLOSE_CODE, "invalid");
  expect(savedKey()).toBeNull();
  expect(conn.getState().keyProblem).toBe("invalid");
  // Without a key the project is closed too: it stays locked, still saying the key was wrong.
  socket().open();
  socket().serverClose(KEY_CLOSE_CODE, "required");
  expect(conn.getState()).toMatchObject({ status: "locked", keyProblem: "invalid", doc: null });
});

test("a read-only viewer's edits are ignored", () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 1, readOnly: true });
  conn.dispatch(addCard);
  expect(conn.getState().pendingCount).toBe(0);
  expect(socket().sent.some((m) => m.t === "op")).toBe(false);
});

test("closing stops reconnecting", async () => {
  const { conn, socket } = setup();
  socket().open();
  conn.close();
  const count = FakeSocket.all.length;
  await Bun.sleep(450);
  expect(FakeSocket.all.length).toBe(count);
});

test("undoes an edit the server refuses and says why until an edit goes through", () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 1 });
  conn.dispatch(addCard);
  const refused = socket().sent.at(-1) as Extract<ClientMessage, { t: "op" }>;
  socket().receive({ t: "ack", opId: refused.opId, code: "project_full", error: "This project is full." });
  expect(conn.getState().doc?.cards.k1).toBeUndefined();
  expect(conn.getState()).toMatchObject({ pendingCount: 0, rejected: { code: "project_full", error: "This project is full." } });

  // Someone else's edit doesn't clear it; this client's next accepted edit does.
  socket().receive({ t: "op", opId: "other", op: { type: "updateProject", title: "Renamed" }, at: Date.now(), version: 2 });
  expect(conn.getState().rejected).not.toBeNull();
  conn.dispatch({ type: "updateProject", title: "Mine" });
  const sent = socket().sent.at(-1) as Extract<ClientMessage, { t: "op" }>;
  socket().receive({ t: "op", opId: sent.opId, op: sent.op, at: Date.now(), version: 3 });
  expect(conn.getState().rejected).toBeNull();
});

test("a plain ack drops the edit without an error", () => {
  const { conn, socket } = setup();
  socket().open();
  socket().receive({ t: "init", doc: doc(), version: 1, peers: 1 });
  conn.dispatch(addCard);
  const sent = socket().sent.at(-1) as Extract<ClientMessage, { t: "op" }>;
  socket().receive({ t: "ack", opId: sent.opId });
  expect(conn.getState()).toMatchObject({ pendingCount: 0, rejected: null });
});
