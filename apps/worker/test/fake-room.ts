/**
 * A thin fake of the Durable Object runtime, enough to drive ProjectRoom under `bun test`: its
 * SQLite storage on bun:sqlite, alarms, hibernatable WebSockets and the stats registry it reports to.
 * Import `openRoom` only after `installRuntime()` has run (see project-room.test.ts).
 */
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import type { ProjectReport } from "@kban/shared/site-stats";
import type { ClientMessage, ServerMessage } from "@kban/shared/types";

/** A server-side socket as the room sees it, recording what it's sent. */
export class FakeSocket {
  readyState = 1;
  sent: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private attachment: unknown = null;

  send(data: string) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(JSON.parse(data));
  }
  close(code: number, reason: string) {
    this.closed ??= { code, reason };
    this.readyState = 3;
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
  /** Messages of one kind, in order. */
  of<T extends ServerMessage["t"]>(t: T): Extract<ServerMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
  }
}

let installed = false;

/** Stands in for `cloudflare:workers` and the Workers globals the room uses. Call before importing it. */
export function installRuntime() {
  if (installed) return;
  installed = true;
  mock.module("cloudflare:workers", () => ({
    DurableObject: class {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
    },
  }));
  Object.assign(globalThis, {
    WebSocketPair: class {
      0 = new FakeSocket();
      1 = new FakeSocket();
    },
    WebSocketRequestResponsePair: class {
      constructor(
        public request: string,
        public response: string,
      ) {}
    },
  });
}

/** What the room exposes to the runtime. */
export interface Room {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: FakeSocket, raw: string | ArrayBuffer): Promise<void>;
  webSocketClose(ws: FakeSocket, code: number, reason: string): Promise<void>;
  alarm(): Promise<void>;
}

export class FakeStats {
  reports: ProjectReport[] = [];
  media: number[] = [];
  failing = false;
  async report(report: ProjectReport) {
    if (this.failing) throw new Error("stats registry is down");
    this.reports.push(structuredClone(report));
  }
  async addMedia(bytes: number) {
    this.media.push(bytes);
  }
}

/**
 * One project's Durable Object: storage, sockets and alarm outlive any one ProjectRoom instance,
 * so `evict()` can rebuild the room on them as the runtime does after hibernation.
 */
export class FakeProject {
  readonly db = new Database(":memory:");
  sockets: FakeSocket[] = [];
  alarm: number | null = null;
  waiting: Promise<unknown>[] = [];
  stats = new FakeStats();
  room!: Room;
  readonly origin = "https://kban.test";

  constructor(
    private RoomClass: new (ctx: unknown, env: unknown) => Room,
    readonly id = "3c5f5d83-d805-4e41-bba5-7a69e0ea588b",
  ) {}

  /** Builds a fresh room on this project's storage. */
  evict(): Room {
    const db = this.db;
    const sql = {
      exec: (query: string, ...bindings: (string | number | null)[]) => {
        const rows = db.query(query).all(...bindings) as Record<string, unknown>[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}`);
            return rows[0];
          },
        };
      },
      get databaseSize() {
        const { n } = db.query(`SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()`).get() as { n: number };
        return n;
      },
    };
    const ctx = {
      id: { toString: () => "do-" + this.id },
      storage: {
        sql,
        transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
        setAlarm: async (at: number) => {
          this.alarm = at;
        },
        getAlarm: async () => this.alarm,
      },
      acceptWebSocket: (ws: FakeSocket) => {
        this.sockets.push(ws);
      },
      getWebSockets: () => this.sockets.filter((ws) => !ws.closed),
      setWebSocketAutoResponse: () => {},
      waitUntil: (p: Promise<unknown>) => {
        this.waiting.push(p);
      },
    };
    const stats = this.stats;
    const env = { STATS: { idFromName: (name: string) => name, get: () => stats } };
    this.room = new this.RoomClass(ctx, env);
    return this.room;
  }

  url(action = "", item?: string) {
    return `${this.origin}/api/p/${this.id}${action ? `/${action}` : ""}${item ? `/${item}` : ""}`;
  }

  request(method: string, action = "", { body, key, item, headers = {} }: { body?: unknown; key?: string; item?: string; headers?: Record<string, string> } = {}) {
    return this.room.fetch(
      new Request(this.url(action, item), {
        method,
        headers: { ...(key ? { "X-Kban-Key": key } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body),
      }),
    );
  }

  /** POSTs ops and returns the JSON reply with its status. */
  async ops(ops: unknown, key?: string): Promise<{ status: number; body: any }> {
    const res = await this.request("POST", "ops", { body: ops, key });
    return { status: res.status, body: await res.json() };
  }

  async get(action = "", key?: string, item?: string): Promise<{ status: number; body: any }> {
    const res = await this.request("GET", action, { key, item });
    return { status: res.status, body: await res.json() };
  }

  /** Opens a WebSocket the way a browser does, returning the server's end. */
  async connect(): Promise<FakeSocket> {
    const before = this.sockets.length;
    const res = await this.room.fetch(new Request(this.url("ws"), { headers: { Upgrade: "websocket" } }));
    if (res.status !== 101) throw new Error(`Upgrade refused: ${res.status}`);
    return this.sockets[before]!;
  }

  send(ws: FakeSocket, msg: ClientMessage) {
    return this.room.webSocketMessage(ws, JSON.stringify(msg));
  }

  /** Raw stored rows, to check what was persisted. */
  meta(key: string): string | undefined {
    return (this.db.query(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | null)?.value;
  }
}
