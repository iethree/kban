import { DurableObject } from "cloudflare:workers";
import { describeOp, mergeActivity, type ActivityEntry, type ActivityEvent, type Actor } from "@kban/shared/activity";
import { randomProjectColor } from "@kban/shared/colors";
import { needsGuess } from "@kban/shared/column-icons";
import { applyOp, claimConflict, emptyDoc, resolveCardRef } from "@kban/shared/reducer";
import { LIMITS, type ClientMessage, type Doc, type Op, type ServerMessage } from "@kban/shared/types";
import { KEY_CLOSE_CODE, KEY_HEADER, KEY_RE, OLD_KEY_HEADER, PUBLIC_ACCESS, generateKey, hashKey, keyHint, type KeyInfo, type PublicAccess } from "@kban/shared/keys";
import { spellLabels } from "@kban/shared/labels";
import { cleanLabels, exportDoc, importDoc, newId, sanitizeOp } from "@kban/shared/validate";
import { projectPath } from "@kban/shared/urls";
import { dayOf, type DayCounts, type ProjectReport } from "@kban/shared/site-stats";
import { guessColumnIcons } from "./icon-guess";
import { storeMedia } from "./media";
import { documentMarkdown, projectLlmsTxt } from "./llms";
import { Backups, type BackupReason } from "./backups";
import { readBodyWithin } from "./limited-body";
import { OpIds } from "./op-ids";
import {
  MAX_IMPORT_FILE_BYTES,
  PROJECT_FULL,
  importTooLargeError,
  projectBytes,
  projectFullError,
  refuseGrowth,
  sizeDelta,
} from "./project-size";
import { SCHEMA_TOO_NEW, SCHEMA_VERSION, migrate } from "./schema";
import { statsRoom } from "./stats-room";

// A display label only. Never use the caller's name for permissions or usage counters.
function activityName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, LIMITS.assignee) || undefined;
}

const MAX_HTTP_OPS = 100;
/** Activity rows kept per project; older ones are pruned. */
const MAX_ACTIVITY = 10_000;
/** How long usage counts wait before they're sent to the /stats registry, so a busy project reports a few times an hour. */
const STATS_FLUSH_MS = 5 * 60_000;
/**
 * Request counts are kept in memory and written to storage at most this often (edits write them
 * straight away, being writes anyway), so a burst of reads doesn't rewrite them each time. Requests
 * counted since the last write are lost if the object is evicted first; they're only statistics.
 */
const STATS_SAVE_MS = 30_000;

type Row = { id: string; data: string };
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * One instance per project. Holds the authoritative document, persists it to
 * SQLite (project metadata in one row, one row per card and per document), and
 * relays ops to every connected browser over hibernatable WebSockets. Agents
 * can make the same edits over plain HTTP via `POST /ops`.
 */
export class ProjectRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  private doc: Doc | null = null;
  private version = 0;
  /** projectBytes(doc), kept up to date as ops apply so it's only measured in full on load. */
  private bytes = 0;
  /** `columnId:name` pairs with a guess in flight, so repeated triggers don't ask twice. */
  private guessing = new Set<string>();
  /** Usage counts not yet sent to the stats registry, by day; saved to meta now and then (see STATS_SAVE_MS). */
  private pendingStats: Record<number, DayCounts> | null = null;
  /** When pendingStats was last written to storage. */
  private statsSavedAt = 0;
  /**
   * True while the object's storage has never been written: nobody has made a project with this
   * id. Reads answer as for an empty project without touching storage, and the schema is only made
   * by the first write (see ensureStorage), so a request for an id that doesn't exist stores nothing.
   */
  private blank: boolean;
  /** Op ids already taken from sockets, so an op resent after a reconnect isn't applied twice. */
  private opIds: OpIds;
  /** Copies of the project taken before an import or restore replaced it. */
  private backups: Backups;
  /**
   * The schema version of storage written by a newer build of the server (after a rollback), or null.
   * Such storage is left alone: every request is refused rather than risk writing over what this
   * build doesn't understand.
   */
  private tooNew: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.blank = !hasMetaTable(this.sql);
    // Runs before any request or socket message is delivered, since the constructor is synchronous.
    const schema = this.blank ? { ok: true as const } : migrate(ctx.storage);
    if (!schema.ok) {
      this.tooNew = schema.found;
      const found = Number.isNaN(schema.found) ? "an unreadable schema version" : `schema version ${schema.found}`;
      console.error(`Project storage has ${found}, newer than this build's ${SCHEMA_VERSION}; refusing to touch it.`);
    }
    this.opIds = new OpIds(this.sql);
    this.backups = new Backups(this.sql);
    // Keepalive pings from clients are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // -- persistence ----------------------------------------------------------

  /** Makes the schema on blank storage; called before the first write. */
  private ensureStorage() {
    if (!this.blank) return;
    // Blank storage has no schema version, so this always runs every migration.
    migrate(this.ctx.storage);
    this.blank = false;
  }

  /** Rows a query finds; none on blank storage, which has no tables yet. */
  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.blank ? [] : this.sql.exec<T>(query, ...bindings).toArray();
  }

  private load(): Doc {
    if (this.doc) return this.doc;
    const meta = new Map(this.rows<{ key: string; value: string }>(`SELECT key, value FROM meta`).map((r) => [r.key, r.value]));
    const project = meta.get("project");
    this.version = Number(meta.get("version") ?? 0);
    if (!project) {
      this.doc = emptyDoc();
      this.bytes = projectBytes(this.doc);
      return this.doc;
    }
    const rows = (table: string) =>
      Object.fromEntries(this.sql.exec<Row>(`SELECT id, data FROM ${table}`).toArray().map((r) => [r.id, JSON.parse(r.data)]));
    // Projects saved by older builds were brought up to date by the migrations in schema.ts.
    const doc: Doc = { ...JSON.parse(project), cards: rows("cards"), documents: rows("documents") };
    this.doc = doc;
    this.bytes = projectBytes(doc);
    this.guessIcons();
    return doc;
  }

  /** Writes rows whose object identity changed; the reducer leaves untouched entries as-is. */
  private syncTable<T>(table: string, prev: Record<string, T>, next: Record<string, T>) {
    if (prev === next) return;
    for (const [id, value] of Object.entries(next)) {
      if (prev[id] !== value) this.sql.exec(`INSERT OR REPLACE INTO ${table} (id, data) VALUES (?, ?)`, id, JSON.stringify(value));
    }
    for (const id of Object.keys(prev)) {
      if (!next[id]) this.sql.exec(`DELETE FROM ${table} WHERE id = ?`, id);
    }
  }

  private save(prev: Doc, next: Doc, bytes: number) {
    this.ensureStorage();
    this.version++;
    this.persist(prev, next);
    this.doc = next;
    this.bytes = bytes;
  }

  private persist(prev: Doc, next: Doc) {
    this.ctx.storage.transactionSync(() => {
      const { cards, documents, ...project } = next;
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('project', ?)`, JSON.stringify(project));
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?)`, String(this.version));
      this.syncTable("cards", prev.cards, cards);
      this.syncTable("documents", prev.documents, documents);
    });
  }

  // -- activity -------------------------------------------------------------

  /**
   * Writes feed entries attributed to `user` (merging bursts of edits by the
   * same actor into the latest row) and pushes them to browsers.
   */
  private record(events: ActivityEvent[], at: number, user: Actor, agentName?: string) {
    if (!events.length) return;
    const written: ActivityEntry[] = [];
    for (const event of events) {
      const last = this.latestActivity();
      const merged = last && mergeActivity(last, event, at, user, agentName);
      if (merged) {
        const { seq, ...data } = merged;
        this.sql.exec(`UPDATE activity SET at = ?, data = ? WHERE seq = ?`, at, JSON.stringify(data), seq);
        written.push(merged);
        continue;
      }
      const data = { ...event, at, user, agentName };
      const seq = this.sql
        .exec<{ seq: number }>(`INSERT INTO activity (at, data) VALUES (?, ?) RETURNING seq`, at, JSON.stringify(data))
        .one().seq;
      if (seq % 500 === 0) this.sql.exec(`DELETE FROM activity WHERE seq <= ?`, seq - MAX_ACTIVITY);
      written.push({ ...data, seq } as ActivityEntry);
    }
    this.broadcast({ t: "activity", entries: written });
  }

  private latestActivity(): ActivityEntry | null {
    const row = this.sql.exec<{ seq: number; data: string }>(`SELECT seq, data FROM activity ORDER BY seq DESC LIMIT 1`).toArray()[0];
    return row ? { ...JSON.parse(row.data), seq: row.seq } : null;
  }

  /** Newest first, `limit` entries older than `before` (a seq), for the feed and stats. */
  private activityPage(before: number, limit: number): { entries: ActivityEntry[]; more: boolean } {
    const rows = this.rows<{ seq: number; data: string }>(`SELECT seq, data FROM activity WHERE seq < ? ORDER BY seq DESC LIMIT ?`, before, limit + 1);
    return {
      entries: rows.slice(0, limit).map((r) => ({ ...JSON.parse(r.data), seq: r.seq })),
      more: rows.length > limit,
    };
  }

  /**
   * Applies a validated op, persists and broadcasts it, and records it in the
   * activity feed as done by `user`. Returns whether anything changed, or
   * `{ full }` when the op was refused because it would grow the project past
   * LIMITS.projectBytes (`full` being the size it would have made the project).
   */
  private commit(op: Op, opId: string, user: Actor, agentName?: string): boolean | { full: number } {
    const at = Date.now();
    const prev = this.load();
    const next = applyOp(prev, op, at);
    if (next === prev) return false;
    const bytes = this.bytes + sizeDelta(prev, next);
    if (refuseGrowth(op, this.bytes, bytes)) return { full: bytes };
    this.save(prev, next, bytes);
    this.broadcast({ t: "op", opId, op, at, version: this.version });
    // Older clients only include a name on the comment itself.
    const name = agentName ?? (op.type === "addComment" && user === "agent" ? activityName(op.comment.author) : undefined);
    this.record(describeOp(prev, next, op), at, user, name);
    // Icon guesses happen on their own when a project loads; they aren't anyone using it.
    if (op.type !== "guessColumnIcon") this.countUsage({ [user]: 1 }, { save: true });
    if (op.type === "init" || op.type === "addColumn" || op.type === "renameColumn" || op.type === "setColumnIcon") {
      this.guessIcons();
    }
    return true;
  }

  /**
   * Asks the model for an icon for each column whose name no rule recognises,
   * then records the answers as ops so every browser picks them up. Runs in the
   * background; a failure just leaves the fallback icon until the next try.
   */
  private guessIcons() {
    const key = this.env.JEV_API_KEY;
    const doc = this.doc;
    if (!key || !doc?.initialized) return;
    const targets = doc.columns.filter((c) => needsGuess(c) && !this.guessing.has(`${c.id}:${c.name}`));
    if (!targets.length) return;
    const tags = targets.map((c) => `${c.id}:${c.name}`);
    for (const tag of tags) this.guessing.add(tag);
    const work = guessColumnIcons(key, doc, targets)
      .then((guesses) => {
        for (const column of targets) {
          const icon = guesses.get(column.id);
          // Icon guesses don't appear in the feed; they're automated, so count them as the agent's.
          if (icon) this.commit({ type: "guessColumnIcon", id: column.id, name: column.name, icon }, `guess-${newId()}`, "agent");
        }
      })
      .catch((err) => console.error("Column icon guess failed:", err))
      .finally(() => {
        for (const tag of tags) this.guessing.delete(tag);
      });
    this.ctx.waitUntil(work);
  }

  // -- usage stats ----------------------------------------------------------

  private loadPendingStats(): Record<number, DayCounts> {
    if (this.pendingStats) return this.pendingStats;
    const row = this.rows<{ value: string }>(`SELECT value FROM meta WHERE key = 'stats_pending'`)[0];
    return (this.pendingStats = row ? JSON.parse(row.value) : {});
  }

  /**
   * Adds to today's usage counts and makes sure an alarm will send them to the /stats registry.
   * Only a project that exists is counted, so a request for a made-up id leaves no trace.
   * `save` writes the counts to storage now, rather than when STATS_SAVE_MS has passed.
   */
  private countUsage(counts: Partial<DayCounts>, { day = dayOf(Date.now()), save = false } = {}) {
    if (!this.load().initialized) return;
    const pending = this.loadPendingStats();
    const first = Object.keys(pending).length === 0;
    const c = (pending[day] ??= { user: 0, agent: 0, requests: 0 });
    c.user += counts.user ?? 0;
    c.agent += counts.agent ?? 0;
    c.requests += counts.requests ?? 0;
    const now = Date.now();
    if (first || save || now - this.statsSavedAt >= STATS_SAVE_MS) {
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('stats_pending', ?)`, JSON.stringify(pending));
      this.statsSavedAt = now;
    }
    // Counts are only ever pending while an alarm is set: the alarm clears them, or puts them back and sets another.
    if (first) void this.ctx.storage.setAlarm(now + STATS_FLUSH_MS);
  }

  /** Sends pending usage counts, with the project's current size, to the /stats registry. */
  override async alarm() {
    if (this.tooNew !== null) {
      // Pending counts are only ever kept while an alarm is set; keep one set for the newer build to send them.
      await this.ctx.storage.setAlarm(Date.now() + STATS_FLUSH_MS);
      return;
    }
    const days = this.loadPendingStats();
    if (!Object.keys(days).length) return;
    this.pendingStats = {};
    this.sql.exec(`DELETE FROM meta WHERE key = 'stats_pending'`);
    const doc = this.load();
    // Counted by an older build, which counted requests for projects that didn't exist.
    if (!doc.initialized) return;
    const report: ProjectReport = {
      id: this.ctx.id.toString(),
      initialized: doc.initialized,
      createdAt: doc.createdAt,
      bytes: this.sql.databaseSize,
      cards: Object.keys(doc.cards).length,
      documents: Object.keys(doc.documents).length,
      protected: this.hasKeys(),
      days,
    };
    try {
      await statsRoom(this.env).report(report);
    } catch (err) {
      console.error("Stats report failed:", err);
      for (const [day, counts] of Object.entries(days)) this.countUsage(counts, { day: Number(day), save: true });
    }
  }

  // -- keys -----------------------------------------------------------------

  private hasKeys(): boolean {
    return this.rows(`SELECT 1 FROM keys LIMIT 1`).length > 0;
  }

  /**
   * Checks the request's key. Open projects (no keys) let everyone in with `keyId: null`;
   * otherwise returns the matching key's id, or why access is refused.
   */
  private async authorize(request: Request): Promise<KeyCheck> {
    const bearer = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    return this.checkKey(request.headers.get(KEY_HEADER) ?? request.headers.get(OLD_KEY_HEADER) ?? bearer ?? null);
  }

  /** Keys are never accepted in URLs, where they'd be shared along with the link. */
  private async checkKey(given: string | null): Promise<KeyCheck> {
    if (!this.hasKeys()) return { keyId: null };
    if (!given) return this.publicAccess() === "read" ? { keyId: null, readOnly: true } : { denied: "required" };
    if (!KEY_RE.test(given)) return { denied: "invalid" };
    const row = this.sql.exec<{ id: string }>(`SELECT id FROM keys WHERE hash = ?`, await hashKey(given)).toArray()[0];
    return row ? { keyId: row.id } : { denied: "invalid" };
  }

  /** What people without a key may do once the project has keys. */
  private publicAccess(): PublicAccess {
    const row = this.rows<{ value: string }>(`SELECT value FROM meta WHERE key = 'public_access'`)[0];
    return row?.value === "read" ? "read" : "none";
  }

  private async handleAccess(request: Request): Promise<Response> {
    if (request.method === "GET" || request.method === "HEAD") {
      return Response.json({ protected: this.hasKeys(), publicAccess: this.publicAccess() });
    }
    // PUT
    const body = (await request.json().catch(() => null)) as { publicAccess?: unknown } | null;
    if (!this.hasKeys()) return badRequest("Only a project with keys can limit what people without a key can do. Add a key first.");
    const next = body?.publicAccess;
    if (!PUBLIC_ACCESS.includes(next as PublicAccess)) return badRequest(`"publicAccess" must be one of: ${PUBLIC_ACCESS.join(", ")}.`);
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('public_access', ?)`, next as string);
    // Viewers without a key lose access as soon as it's turned off.
    if (next === "none") this.closeSockets((s) => !s.readOnly, "required");
    return Response.json({ ok: true, protected: true, publicAccess: next });
  }

  private listKeys(currentId: string | null): KeyInfo[] {
    return this.rows<{ id: string; hint: string; created_at: number }>(`SELECT id, hint, created_at FROM keys ORDER BY created_at`).map((r) => ({
      id: r.id,
      hint: r.hint,
      createdAt: r.created_at,
      current: r.id === currentId,
    }));
  }

  /** Sends a socket that's allowed in the project and tells everyone else it arrived. */
  private welcome(ws: WebSocket, keyId: string | null, readOnly = false) {
    ws.serializeAttachment({ keyId, ...(readOnly ? { readOnly } : {}) } satisfies SocketState);
    const peers = this.peers();
    const init: ServerMessage = { t: "init", doc: this.load(), version: this.version, peers, ...(readOnly ? { readOnly } : {}) };
    ws.send(JSON.stringify(init));
    this.broadcast({ t: "presence", peers }, ws);
  }

  /** Disconnects browsers that no longer have access, so they ask for a key. */
  private closeSockets(keep: (state: SocketState) => boolean, reason: "required" | "invalid") {
    for (const ws of this.ctx.getWebSockets()) {
      if (keep(socketState(ws))) continue;
      try {
        ws.close(KEY_CLOSE_CODE, reason);
      } catch {
        // Already closing.
      }
    }
  }

  private async handleKeys(request: Request, keyId: string | null, itemId: string | undefined): Promise<Response> {
    if (request.method === "GET" || request.method === "HEAD") return Response.json({ keys: this.listKeys(keyId) });

    if (request.method === "POST") {
      if (!this.load().initialized) return notFound();
      const first = !this.hasKeys();
      const key = generateKey();
      const info = { id: newId(), hint: keyHint(key), createdAt: Date.now() };
      this.sql.exec(`INSERT INTO keys (id, hash, hint, created_at) VALUES (?, ?, ?, ?)`, info.id, await hashKey(key), info.hint, info.createdAt);
      // The project was open until now, so everyone connected came in without a key.
      if (first) this.closeSockets(() => false, "required");
      return Response.json({ ok: true, key, ...info }, { status: 201 });
    }

    // DELETE /keys/<id>
    if (!itemId) return badRequest("Name the key to revoke: DELETE /keys/<id>.");
    if (itemId === keyId) {
      return Response.json({ ok: false, error: "You can't revoke the key you're using. Use another key to revoke this one." }, { status: 409 });
    }
    // The caller's key may have been revoked while its hash was checked; two keys revoking each
    // other at once must not leave the project with none, which would open it to everyone.
    if (keyId && !this.rows(`SELECT 1 FROM keys WHERE id = ?`, keyId).length) return keyDenied("invalid");
    const removed = this.rows(`DELETE FROM keys WHERE id = ? RETURNING id`, itemId).length > 0;
    if (!removed) return Response.json({ ok: false, error: `No key with id "${itemId}".` }, { status: 404 });
    this.closeSockets((s) => s.keyId !== itemId, "invalid");
    return Response.json({ ok: true, revoked: itemId });
  }

  // -- networking -----------------------------------------------------------

  /** Sockets that may see the project: everyone on an open project, and those that sent a valid key. */
  private members(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => !socketState(ws).waiting);
  }

  private peers(exclude?: WebSocket): number {
    return this.members().filter((ws) => ws !== exclude && ws.readyState === WebSocket.OPEN).length;
  }

  private broadcast(msg: ServerMessage, exclude?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const ws of this.members()) {
      if (ws === exclude) continue;
      try {
        ws.send(data);
      } catch {
        // Socket is closing; its close handler will clean up.
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (this.tooNew !== null) return refuse(request, schemaTooNew());
    // Counted before any edits it makes, which save the counts, so the request is saved with them.
    const existed = this.load().initialized;
    if (existed) this.countUsage({ requests: 1 });
    const response = await this.route(request);
    // The request that made the project counts too; one for a project that doesn't exist doesn't.
    if (!existed) this.countUsage({ requests: 1 }, { save: true });
    return response;
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, , , projectId, action = "", itemId] = url.pathname.split("/");

    if (action === "ws") {
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      // Browsers can't set headers on a WebSocket, and a key must never go in a URL, so on a
      // protected project the socket waits for an "auth" message with the key.
      if (this.hasKeys()) server.serializeAttachment({ waiting: true } satisfies SocketState);
      else this.welcome(server, null);
      return new Response(null, { status: 101, webSocket: client });
    }

    const auth = await this.authorize(request);
    if ("denied" in auth) return refuse(request, keyDenied(auth.denied));
    const reading = request.method === "GET" || request.method === "HEAD";
    if (auth.readOnly && !(reading && READ_ACTIONS.has(action))) return refuse(request, readOnlyDenied());

    switch (action) {
      case "keys":
        return this.handleKeys(request, auth.keyId, itemId);

      case "access":
        return this.handleAccess(request);


      case "":
      case "export": {
        const doc = this.load();
        if (!doc.initialized) return notFound();
        return Response.json(exportDoc(doc));
      }

      case "llms.txt": {
        const doc = this.load();
        return new Response(projectLlmsTxt(doc, url.origin, projectId!, this.hasKeys(), auth.readOnly), {
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      }

      case "documents": {
        const doc = this.load();
        const document = itemId ? doc.documents[itemId] : undefined;
        if (!doc.initialized || !document) {
          return new Response("Document not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
        }
        return new Response(documentMarkdown(document), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
      }

      case "ops":
        return this.handleOps(request);

      case "media": {
        if (!this.load().initialized) return refuse(request, notFound());
        const result = await storeMedia(request, this.env.MEDIA, url.origin, this.ctx.id.toString());
        if (!result.ok) return refuse(request, Response.json({ ok: false, error: result.error }, { status: result.status }));
        this.ctx.waitUntil(statsRoom(this.env).addMedia(result.media.size).catch((err) => console.error("Stats media report failed:", err)));
        return Response.json({ ok: true, ...result.media }, { status: 201 });
      }

      case "activity": {
        const doc = this.load();
        if (!doc.initialized) return notFound();
        const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
        const limit = Math.max(1, Math.min(MAX_ACTIVITY, Math.floor(Number(url.searchParams.get("limit")) || 50)));
        return Response.json(this.activityPage(before, limit));
      }

      case "import": {
        let text: string | null;
        try {
          // Counted as it streams, so a chunked upload without a Content-Length can't get past the limit.
          text = await readBodyWithin(request, MAX_IMPORT_FILE_BYTES);
        } catch {
          return badRequest("Couldn't read the request body.");
        }
        if (text === null) return Response.json({ ok: false, error: importTooLargeError() }, { status: 413 });
        let next: Doc;
        try {
          next = importDoc(JSON.parse(text));
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : "Invalid JSON" }, { status: 400 });
        }
        return this.replace(next, actorOf(request), "import");
      }

      case "backups":
        return refuse(request, this.handleBackups(request, url.origin, projectId!, itemId));
    }

    return new Response("Not found", { status: 404 });
  }

  /**
   * Replaces the whole project with `next` (an import, or a restored backup), first saving what was
   * there as a backup. Returns the response for the request that asked for it.
   */
  private replace(next: Doc, by: Actor, reason: BackupReason): Response {
    const prev = this.load();
    if (prev.initialized) next.createdAt = prev.createdAt;
    const bytes = projectBytes(next);
    if (refuseGrowth(null, this.bytes, bytes)) return projectFull(bytes);
    // Taken before anything is replaced; if it can't be written, neither is the import.
    const backup = prev.initialized ? this.backups.save(prev, reason, by) : null;
    this.save(prev, next, bytes);
    this.broadcast({ t: "reset", doc: next, version: this.version });
    this.record([{ kind: "project.imported", title: next.title }], Date.now(), by);
    this.countUsage({ [by]: 1 }, { save: true });
    this.guessIcons();
    return Response.json({ ok: true, ...(backup === null ? {} : { backup }) });
  }

  /**
   * `GET /backups` lists the project's backups, newest first; `GET /backups/<id>` is one as an export
   * file (the format `/import` takes); `POST /backups/<id>` restores it, backing up the current project first.
   */
  private handleBackups(request: Request, origin: string, projectId: string, itemId: string | undefined): Response {
    if (!itemId) {
      const base = `${origin}/api/p/${projectId}/backups`;
      // Blank storage has no backups table; nothing was ever backed up.
      const list = this.blank ? [] : this.backups.list();
      return Response.json({ backups: list.map((b) => ({ ...b, url: `${base}/${b.id}` })) });
    }
    const id = /^\d{1,15}$/.test(itemId) ? Number(itemId) : NaN;
    const file = Number.isNaN(id) || this.blank ? null : this.backups.file(id);
    if (file === null) return Response.json({ ok: false, error: `No backup with id "${itemId}".` }, { status: 404 });
    if (request.method !== "POST") return new Response(file, { headers: { "Content-Type": "application/json; charset=utf-8" } });
    return this.replace(importDoc(JSON.parse(file)), actorOf(request), "restore");
  }

  /**
   * HTTP batch edits for agents and scripts. Accepts `{ ops: [...] }`, a bare
   * array, or a single op. All ops are validated before any are applied. Ids
   * for new columns/cards/documents are generated when omitted, and cards can
   * name their column with `column` instead of `columnId`.
   */
  private async handleOps(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequest("Body must be JSON: {\"ops\": [...]}");
    }
    const rawOps = Array.isArray(body) ? body : isObj(body) && Array.isArray(body.ops) ? body.ops : [body];
    if (rawOps.length === 0) return badRequest("No ops given.");
    if (rawOps.length > MAX_HTTP_OPS) return badRequest(`At most ${MAX_HTTP_OPS} ops per request.`);

    const doc = this.load();
    if (!doc.initialized && !(isObj(rawOps[0]) && rawOps[0].type === "init")) {
      return notFound();
    }

    // Validate against a scratch copy so later ops can refer to things created
    // earlier in the same batch (e.g. init, then addCard by column name).
    const ops: Op[] = [];
    let scratch = doc;
    let bytes = this.bytes;
    for (const [i, raw] of rawOps.entries()) {
      const prepared = this.prepareOp(raw, scratch);
      if (typeof prepared === "string") return badRequest(`ops[${i}]: ${prepared}`);
      const op = sanitizeOp(prepared);
      if (!op) return badRequest(`ops[${i}] is not a valid op. See /llms.txt for the op reference.`);
      if (op.type === "claimCard") {
        const card = scratch.cards[op.id];
        const holder = card && claimConflict(card, op);
        if (card && holder) {
          return Response.json(
            {
              ok: false,
              error: `Card #${card.number} is already claimed by "${holder}". Pick another card, or pass "force": true to take it over.`,
              conflict: { card: card.number, assignee: holder },
            },
            { status: 409 },
          );
        }
      }
      ops.push(op);
      const next = applyOp(scratch, op, Date.now());
      // The whole batch is refused if any op in it would overfill the project, so none are applied.
      const after = bytes + sizeDelta(scratch, next);
      if (refuseGrowth(op, bytes, after)) return projectFull(after, i);
      scratch = next;
      bytes = after;
    }

    const agentName = isObj(body) ? activityName(body.agentName) : undefined;
    const results = ops.map((op) => {
      const id = opTargetId(op);
      // Everything sent to the HTTP API is attributed to "agent".
      const changed = this.commit(op, `http-${newId()}`, "agent", agentName) === true;
      const number = id ? this.load().cards[id]?.number : undefined;
      return { type: op.type, id, ...(number ? { number } : {}), changed };
    });
    const { origin, pathname } = new URL(request.url);
    const url = `${origin}${projectPath(pathname.split("/")[3]!, this.load().title)}`;
    return Response.json({ ok: true, version: this.version, url, results });
  }

  /** Fills in conveniences for HTTP callers. Returns an error message for unresolvable references. */
  private prepareOp(raw: unknown, doc: Doc): unknown {
    if (!isObj(raw)) return raw;
    const op = { ...raw };
    if (op.type === "addCard" || op.type === "moveCard") {
      if (op.columnId === undefined && typeof op.column === "string") {
        const name = op.column.trim().toLowerCase();
        const column = doc.columns.find((c) => c.name.trim().toLowerCase() === name);
        if (!column) return `no column named "${op.column}"`;
        op.columnId = column.id;
      }
    }
    if (CARD_OPS.has(String(op.type)) && (typeof op.id === "number" || typeof op.id === "string")) {
      const id = resolveCardRef(doc, op.id);
      if (id === null) return `no card #${String(op.id).replace("#", "")}`;
      op.id = id;
    }
    if (op.type === "addCard" && isObj(op.card) && op.card.id === undefined) op.card = { ...op.card, id: newId() };
    // Labels join the project's existing spelling ("BUG" → "bug"); a comma-separated string works too.
    const withLabels = op.type === "addCard" ? op.card : op.type === "updateCard" ? op.patch : undefined;
    if (isObj(withLabels) && withLabels.labels !== undefined) {
      const labels = cleanLabels(withLabels.labels);
      if (!labels) return "labels must be a list of strings";
      const fixed = { ...withLabels, labels: spellLabels(doc.cards, labels) };
      if (op.type === "addCard") op.card = fixed;
      else op.patch = fixed;
    }
    // Everything over HTTP is an agent's: its comments are agent comments, and what it reads are people's comments.
    if (op.type === "addComment" && isObj(op.comment)) op.comment = { ...op.comment, by: "agent", ...(op.comment.id === undefined ? { id: newId() } : {}) };
    if (op.type === "readComments") op.by = "agent";
    if (op.type === "addDocument" && isObj(op.document) && op.document.id === undefined)
      op.document = { ...op.document, id: newId() };
    if (op.type === "addColumn" && op.id === undefined) op.id = newId();
    if (op.type === "init" && Array.isArray(op.columns)) {
      op.columns = op.columns.map((c) => (typeof c === "string" ? { id: newId(), name: c } : isObj(c) && c.id === undefined ? { ...c, id: newId() } : c));
    }
    if (op.type === "init") {
      op.title ??= "Untitled project";
      op.description ??= "";
      op.color ??= randomProjectColor();
    }
    return op;
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (this.tooNew !== null) {
      // A socket accepted by the newer build before a rollback. 1013 is "try again later".
      try {
        ws.close(1013, SCHEMA_TOO_NEW);
      } catch {
        // Already closing.
      }
      return;
    }
    // Counted like an HTTP request (see fetch).
    const existed = this.load().initialized;
    if (existed) this.countUsage({ requests: 1 });
    await this.handleMessage(ws, raw);
    if (!existed) this.countUsage({ requests: 1 }, { save: true });
  }

  private async handleMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.t === "auth") {
      // Only a socket still waiting for its key needs one; on an open project it's ignored.
      if (!socketState(ws).waiting) return;
      const auth = await this.checkKey(typeof msg.key === "string" ? msg.key : null);
      if ("denied" in auth) ws.close(KEY_CLOSE_CODE, auth.denied);
      else this.welcome(ws, auth.keyId, auth.readOnly);
      return;
    }
    const state = socketState(ws);
    if (state.waiting) return;
    if (msg?.t !== "op" || typeof msg.opId !== "string") return;

    const opId = msg.opId.slice(0, 64);
    // Viewers without a key can't edit; the ack makes their app drop the edit.
    if (state.readOnly) return ws.send(JSON.stringify({ t: "ack", opId } satisfies ServerMessage));
    const op = sanitizeOp(msg.op);
    // Invalid, no-op and already-seen ops are acked back so the sender drops them from its pending queue.
    // A repeat is a resend after a reconnect lost the echo; applying it again could duplicate a note.
    // Until a project exists only an init op can change it, so no other op's id is worth storing.
    const ack = () => ws.send(JSON.stringify({ t: "ack", opId } satisfies ServerMessage));
    if (!op || (op.type !== "init" && !this.load().initialized)) return ack();
    this.ensureStorage();
    if (!this.opIds.claim(opId)) return ack();
    // Desktop agents share a socket with the user. Older clients only mark agent comments.
    const agentName = activityName(msg.agentName);
    const user = op.type === "addComment" ? op.comment.by : agentName ? "agent" : "user";
    const result = this.commit(op, opId, user, user === "agent" ? agentName : undefined);
    if (typeof result === "object") {
      // Tell the sender why its edit didn't stick; its app drops the edit and shows the error.
      const refused: ServerMessage = { t: "ack", opId, code: PROJECT_FULL, error: projectFullError(result.full) };
      return ws.send(JSON.stringify(refused));
    }
    if (!result) ack();
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    this.broadcast({ t: "presence", peers: this.peers(ws) }, ws);
  }

  override async webSocketError(ws: WebSocket) {
    this.broadcast({ t: "presence", peers: this.peers(ws) }, ws);
  }
}

/** Every version of the schema has the meta table, so storage without one has never been written. */
const hasMetaTable = (sql: SqlStorage) =>
  sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).toArray().length > 0;

function opTargetId(op: Op): string | undefined {
  switch (op.type) {
    case "init":
    case "updateProject":
    case "setLabelColor":
      return undefined;
    case "addCard":
      return op.card.id;
    case "addDocument":
      return op.document.id;
    default:
      return op.id;
  }
}

/** `readOnly`: no key, on a protected project that lets people without one look. */
type KeyCheck = { keyId: string | null; readOnly?: boolean } | { denied: "required" | "invalid" };

/**
 * What a socket is allowed to see: nothing while `waiting` for its key; then everything, with the
 * key's id (null on an open project) or, for a viewer without a key, `readOnly`.
 */
type SocketState = { keyId?: string | null; waiting?: boolean; readOnly?: boolean };

/** What people without a key may still GET on a read-only project. */
const READ_ACTIONS = new Set(["", "export", "llms.txt", "documents", "activity", "access"]);
const socketState = (ws: WebSocket): SocketState => (ws.deserializeAttachment() as SocketState | null) ?? {};

/**
 * Who sent an HTTP request that isn't an op batch (an import or a restore).
 * The browser app marks its own uploads with `X-Kban-Actor: user` (`X-Kanban-Actor` before the rename); anything
 * else over HTTP is treated as an agent.
 */
const actorOf = (request: Request): Actor =>
  (request.headers.get("X-Kban-Actor") ?? request.headers.get("X-Kanban-Actor")) === "user" ? "user" : "agent";

/** Ops whose `id` is a card, which HTTP callers may give as a card number (12 or "#12"). */
const CARD_OPS = new Set([
  "updateCard",
  "moveCard",
  "deleteCard",
  "claimCard",
  "appendToCard",
  "setCardRun",
  "addComment",
  "readComments",
  "deleteComment",
]);

const keyDenied = (reason: "required" | "invalid") =>
  Response.json(
    {
      ok: false,
      code: reason === "required" ? "key_required" : "key_invalid",
      error:
        reason === "required"
          ? `This project is protected by a key. Send it in the ${KEY_HEADER} header.`
          : "That key isn't valid for this project. It may have been revoked.",
    },
    { status: 401 },
  );

/**
 * Answers without using the request's body. The runtime reports an error for a body nobody read
 * (cancelling it isn't enough), so read it through first, a chunk at a time to keep memory flat.
 */
async function refuse(request: Request, response: Response): Promise<Response> {
  const reader = request.body?.getReader();
  try {
    while (reader && !(await reader.read()).done);
  } catch {
    // The client went away; nothing left to read.
  }
  return response;
}

const readOnlyDenied = () =>
  Response.json(
    { ok: false, code: "read_only", error: `Without a key this project is read-only. Send a key in the ${KEY_HEADER} header to change it.` },
    { status: 403 },
  );

/** 413 for an import or op batch that would grow the project past LIMITS.projectBytes. */
const projectFull = (bytes: number, index?: number) =>
  Response.json(
    { ok: false, code: PROJECT_FULL, error: `${index === undefined ? "" : `ops[${index}]: `}${projectFullError(bytes)}` },
    { status: 413 },
  );

/** 503 while the project's storage is from a newer build: it's there, but this build can't safely open it. */
const schemaTooNew = () =>
  Response.json(
    {
      ok: false,
      code: SCHEMA_TOO_NEW,
      error: "This project was saved by a newer version of the kban server than the one running now. Try again in a few minutes.",
    },
    { status: 503, headers: { "Retry-After": "300" } },
  );

const badRequest = (error: string) => Response.json({ ok: false, error }, { status: 400 });
const notFound = () =>
  Response.json(
    {
      ok: false,
      error: 'Project not found. Create it with `kban new "Title"`, or by POSTing an init op to /ops (see /llms.txt).',
    },
    { status: 404 },
  );
