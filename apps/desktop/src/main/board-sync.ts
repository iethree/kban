import { ProjectConnection, type ConnectionState, type ConnectionStatus } from "@kban/client/connection";
import type { ActivityEntry } from "@kban/shared/activity";
import { KEY_HEADER } from "@kban/shared/keys";
import { MAX_MEDIA_BYTES, mediaUploadHeaders } from "@kban/shared/media";
import type { Doc, Op } from "@kban/shared/types";
import type { ProjectRegistry } from "./registry";

/** Where BoardSync sends updates: in the app, every window's renderer. */
export interface BoardSink {
  state(projectId: string, state: ConnectionState): void;
  activity(projectId: string, entries: ActivityEntry[]): void;
  /** A board was renamed, so the stored project list changed. */
  projectsChanged(): void;
}

interface Board {
  connection: ProjectConnection;
  unsubscribe: () => void;
  /** An update is queued for the sink; several changes in one tick send one update. */
  queued: boolean;
}

/**
 * Keeps one live connection per open project in the main process, so keys never reach the window
 * and the supervisor sees the same board the user does. The board only works online: callers watch
 * `onStatus` and stop work while a project is offline.
 */
export class BoardSync {
  private boards = new Map<string, Board>();
  private statusListeners = new Set<(projectId: string, status: ConnectionStatus) => void>();
  private docListeners = new Set<(projectId: string, doc: Doc) => void>();

  constructor(
    private readonly registry: ProjectRegistry,
    private readonly sink: BoardSink,
    private readonly WebSocketImpl?: typeof WebSocket,
  ) {}

  /** Connects to the project if it isn't already, and returns its current state. */
  open(projectId: string): ConnectionState {
    return this.board(projectId).connection.getState();
  }

  close(projectId: string) {
    const board = this.boards.get(projectId);
    if (!board) return;
    board.unsubscribe();
    board.connection.close();
    this.boards.delete(projectId);
  }

  closeAll() {
    for (const id of [...this.boards.keys()]) this.close(id);
  }

  dispatch(projectId: string, op: Op, agentName?: string) {
    this.boards.get(projectId)?.connection.dispatch(op, agentName);
  }

  retry(projectId: string) {
    this.boards.get(projectId)?.connection.retry();
  }

  /** Reconnects closed sockets now, e.g. after the Mac wakes or the network returns. */
  wakeAll() {
    for (const board of this.boards.values()) board.connection.wake();
  }

  status(projectId: string): ConnectionStatus | null {
    return this.boards.get(projectId)?.connection.getState().status ?? null;
  }

  onStatus(listener: (projectId: string, status: ConnectionStatus) => void) {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** The board's document changed; several changes in one tick call once. */
  onDoc(listener: (projectId: string, doc: Doc) => void) {
    this.docListeners.add(listener);
    return () => {
      this.docListeners.delete(listener);
    };
  }

  /** Saves a key the user entered and connects again with it. */
  setKey(projectId: string, key: string) {
    void this.registry.setKey(projectId, key);
    this.retry(projectId);
  }

  private board(projectId: string): Board {
    const existing = this.boards.get(projectId);
    if (existing) return existing;
    const project = this.registry.get(projectId);
    if (!project) throw new Error(`No project ${projectId} in the app.`);

    const connection = new ProjectConnection({
      origin: project.origin,
      projectId,
      getKey: () => this.registry.key(projectId),
      // The server turned the key down, so it was revoked: forget it, as the web app does.
      clearKey: () => void this.registry.setKey(projectId, null),
      ...(this.WebSocketImpl ? { WebSocket: this.WebSocketImpl } : {}),
    });
    const board: Board = { connection, unsubscribe: () => {}, queued: false };
    let status = connection.getState().status;
    let title = project.title;

    const offState = connection.subscribe(() => {
      const state = connection.getState();
      if (state.status !== status) {
        status = state.status;
        for (const listener of this.statusListeners) listener(projectId, status);
      }
      if (state.doc?.initialized && state.doc.title && state.doc.title !== title) {
        title = state.doc.title;
        this.registry.rename(projectId, title);
        this.sink.projectsChanged();
      }
      if (board.queued) return;
      board.queued = true;
      queueMicrotask(() => {
        board.queued = false;
        if (this.boards.get(projectId) !== board) return;
        const state = connection.getState();
        this.sink.state(projectId, state);
        if (state.doc?.initialized) for (const listener of this.docListeners) listener(projectId, state.doc);
      });
    });
    const offActivity = connection.subscribeActivity((entries) => this.sink.activity(projectId, entries));
    board.unsubscribe = () => {
      offState();
      offActivity();
    };
    this.boards.set(projectId, board);
    connection.start();
    return board;
  }
}

/**
 * GETs from a project's API with its key, for the window, which has no key and can't reach the
 * server itself. Only API paths under the project are allowed.
 */
export async function projectGet(registry: ProjectRegistry, projectId: string, path: string): Promise<{ status: number; body: string }> {
  const project = registry.get(projectId);
  if (!project) return { status: 404, body: JSON.stringify({ error: "No such project in the app." }) };
  // fetch() resolves dot segments, encoded ones (%2e) too, which would reach API paths outside the project.
  if (!/^\/[A-Za-z0-9/_\-?=&.%]*$/.test(path) || /\.\.|%2e/i.test(path)) {
    return { status: 400, body: JSON.stringify({ error: "Bad path." }) };
  }
  const key = registry.key(projectId);
  try {
    const res = await fetch(`${project.origin}/api/p/${projectId}${path}`, { headers: key ? { [KEY_HEADER]: key } : {} });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    return { status: 503, body: JSON.stringify({ error: `Couldn't reach ${project.origin}: ${err instanceof Error ? err.message : err}` }) };
  }
}

/** Uploads an image or video for the window, which has no key. The server checks its type and size. */
export async function projectUpload(
  registry: ProjectRegistry,
  projectId: string,
  file: { name: string; type: string; data: Uint8Array<ArrayBuffer> },
): Promise<{ status: number; body: string }> {
  const project = registry.get(projectId);
  if (!project) return { status: 404, body: JSON.stringify({ error: "No such project in the app." }) };
  if (!(file?.data instanceof Uint8Array) || file.data.byteLength > MAX_MEDIA_BYTES) {
    return { status: 413, body: JSON.stringify({ error: "That file is too large to upload." }) };
  }
  const key = registry.key(projectId);
  const headers: Record<string, string> = { ...mediaUploadHeaders(file), ...(key ? { [KEY_HEADER]: key } : {}) };
  try {
    const res = await fetch(`${project.origin}/api/p/${projectId}/media`, { method: "POST", headers, body: file.data });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    return { status: 503, body: JSON.stringify({ error: `Couldn't reach ${project.origin}: ${err instanceof Error ? err.message : err}` }) };
  }
}
