import type { ActivityEntry } from "@kban/shared/activity";
import { applyOp } from "@kban/shared/reducer";
import type { ClientMessage, Doc, Op, ServerMessage } from "@kban/shared/types";
import { KEY_CLOSE_CODE } from "@kban/shared/keys";
import { newId } from "@kban/shared/validate";

/** "locked": the project is protected and this client's key is missing or no longer valid. */
export type ConnectionStatus = "connecting" | "open" | "offline" | "locked";

export interface ConnectionState {
  doc: Doc | null;
  status: ConnectionStatus;
  peers: number;
  pendingCount: number;
  /** Why the server refused this client's key, while `status` is "locked". */
  keyProblem: "required" | "invalid" | null;
  /** No key, on a protected project that lets people without one look but not edit. */
  readOnly: boolean;
  /**
   * The server turned down this client's last edit, and why (`code` such as "project_full"). The
   * edit has been undone. Cleared once one of this client's edits goes through again.
   */
  rejected: { error: string; code?: string } | null;
}

export interface ConnectionOptions {
  /** The server, e.g. "https://kban.dev". */
  origin: string;
  projectId: string;
  /** This client's key for the project, read again on every connect. */
  getKey: () => string | null;
  /** Called when the server turns the key down, so the caller can forget it. */
  clearKey?: () => void;
  /** Defaults to the global WebSocket (browsers, Bun, Node 22+, Electron). */
  WebSocket?: typeof WebSocket;
}

interface Pending {
  opId: string;
  op: Op;
}

/**
 * Keeps a project document in sync with its Durable Object, without depending on a UI framework.
 *
 * Local edits are applied optimistically and queued as pending ops. The server applies ops in the
 * order it receives them and broadcasts each one; every client folds those into its `confirmed`
 * copy, drops its own ops as they are echoed back, and re-applies whatever is still pending on top.
 * Because the reducer is shared and deterministic, everyone converges on the same state.
 */
export class ProjectConnection {
  private state: ConnectionState = {
    doc: null,
    status: "connecting",
    peers: 1,
    pendingCount: 0,
    keyProblem: null,
    readOnly: false,
    rejected: null,
  };
  private confirmed: Doc | null = null;
  private pending: Pending[] = [];
  private socket: WebSocket | null = null;
  private listeners = new Set<() => void>();
  private activityListeners = new Set<(entries: ActivityEntry[]) => void>();
  private running = false;
  /** The server turned down this client's key, so it was cleared; say so even after reconnecting without one. */
  private keyRejected = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private readonly WS: typeof WebSocket;

  constructor(private readonly options: ConnectionOptions) {
    this.WS = options.WebSocket ?? globalThis.WebSocket;
  }

  getState = (): ConnectionState => this.state;

  /** Calls `listener` whenever the state changes; returns an unsubscribe function. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Calls `listener` with feed entries as they're recorded; returns an unsubscribe function. */
  subscribeActivity = (listener: (entries: ActivityEntry[]) => void) => {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  };

  /** Connects. Safe to call again after `close()`. */
  start() {
    if (this.running) return;
    this.running = true;
    this.retries = 0;
    this.connect();
  }

  close() {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    const ws = this.socket;
    this.socket = null;
    ws?.close();
  }

  dispatch = (op: Op) => {
    if (this.state.readOnly) return;
    const p = { opId: newId(), op };
    this.pending.push(p);
    this.send(p);
    this.recompute();
  };

  /** Connects again, e.g. after the user enters a key. A new key gets a fresh verdict. */
  retry = () => {
    this.set({ keyProblem: null });
    this.reconnect();
  };

  /** Reconnects straight away if the socket is closed, e.g. when the network returns. */
  wake = () => {
    if (this.running && this.socket?.readyState === this.WS.CLOSED) {
      this.retries = 0;
      this.connect();
    }
  };

  private set(patch: Partial<ConnectionState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private recompute() {
    let next = this.confirmed;
    if (!next) return;
    const now = Date.now();
    for (const p of this.pending) next = applyOp(next, p.op, now);
    this.set({ doc: next, pendingCount: this.pending.length });
  }

  private send(p: Pending) {
    const ws = this.socket;
    if (ws?.readyState !== this.WS.OPEN) return;
    ws.send(JSON.stringify({ t: "op", opId: p.opId, op: p.op } satisfies ClientMessage));
  }

  private reconnect() {
    if (!this.running) return;
    this.retries = 0;
    const ws = this.socket;
    this.socket = null;
    ws?.close();
    this.connect();
  }

  private handle(msg: ServerMessage) {
    switch (msg.t) {
      case "init":
        // Only now is this client in: a protected project waits for the key first.
        // A viewer may be one whose key just stopped working; keep saying so.
        if (!msg.readOnly) this.keyRejected = false;
        // Edits made before it turned out this client can only look are dropped.
        if (msg.readOnly) this.pending = [];
        this.confirmed = msg.doc;
        this.set({
          status: "open",
          readOnly: !!msg.readOnly,
          peers: msg.peers,
          ...(msg.readOnly ? {} : { keyProblem: null }),
        });
        // The server ignores op ids it has already applied (some ops, like appending a note, aren't
        // idempotent), so resending anything unacknowledged is safe. Keep each op's id stable for that.
        for (const p of this.pending) this.send(p);
        break;
      case "reset":
        this.confirmed = msg.doc;
        break;
      case "op": {
        if (this.confirmed) this.confirmed = applyOp(this.confirmed, msg.op, msg.at);
        const mine = this.pending.some((p) => p.opId === msg.opId);
        this.pending = this.pending.filter((p) => p.opId !== msg.opId);
        if (mine && this.state.rejected) this.set({ rejected: null });
        break;
      }
      case "ack":
        this.pending = this.pending.filter((p) => p.opId !== msg.opId);
        if (msg.error) this.set({ rejected: { error: msg.error, ...(msg.code ? { code: msg.code } : {}) } });
        break;
      case "presence":
        this.set({ peers: msg.peers });
        return;
      case "activity":
        for (const listener of this.activityListeners) listener(msg.entries);
        return;
    }
    this.recompute();
  }

  private connect() {
    clearTimeout(this.retryTimer);
    const { origin, projectId, getKey } = this.options;
    const key = getKey();
    const ws = new this.WS(`${origin.replace(/^http/, "ws")}/api/p/${projectId}/ws`);
    this.socket = ws;
    this.set({ status: this.retries === 0 ? "connecting" : "offline" });

    // This socket's own keepalive: an older socket closing late mustn't stop it.
    let ping: ReturnType<typeof setInterval> | undefined;
    ws.onopen = () => {
      // A protected project sends nothing until it has the key, which never goes in the URL.
      ws.send(JSON.stringify({ t: "auth", key } satisfies ClientMessage));
      this.retries = 0;
      ping = this.pingTimer = setInterval(() => ws.readyState === this.WS.OPEN && ws.send("ping"), 25_000);
    };
    ws.onmessage = (e) => {
      if (e.data === "pong") return;
      try {
        this.handle(JSON.parse(String(e.data)));
      } catch (err) {
        console.error("Bad message from server", err);
      }
    };
    const lock = (problem: "required" | "invalid") => {
      // Retrying won't help: wait for a key. Don't keep showing a board this client can't access.
      this.confirmed = null;
      this.set({ doc: null, keyProblem: problem, status: "locked" });
    };
    ws.onclose = (e) => {
      clearInterval(ping);
      if (!this.running || this.socket !== ws) return;
      // A key saved since this socket connected (e.g. the first key, just created here) may work.
      const keyChanged = getKey() !== key;
      if (e.code === KEY_CLOSE_CODE) {
        if (keyChanged) return this.reconnect();
        if (e.reason === "invalid") {
          // A wrong or revoked key is no use to keep. Without it the project may still be
          // readable; if not, the next close asks for a key.
          this.keyRejected = true;
          this.options.clearKey?.();
          this.set({ keyProblem: "invalid" });
          return this.reconnect();
        }
        return lock(this.keyRejected ? "invalid" : "required");
      }
      this.set({ status: "offline" });
      this.retryTimer = setTimeout(() => this.connect(), Math.min(10_000, 400 * 2 ** this.retries++));
    };
  }
}
