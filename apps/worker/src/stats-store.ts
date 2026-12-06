import {
  SERIES_DAYS,
  DAY_MS,
  dayOf,
  rollingActive,
  type ProjectRank,
  type ProjectReport,
  type SeriesPoint,
  type SiteStats,
} from "@kban/shared/site-stats";

/** The part of a Durable Object's SqlStorage the store uses, so tests can run it on bun:sqlite. */
export interface Sql {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

/** Per-day rows older than this are dropped. */
const RETAIN_DAYS = 400;
const TOP = 5;

type ProjectRow = { id: string; bytes: number; cards: number; documents: number; protected: number };

/**
 * The registry behind /stats: the latest size of every project that has
 * reported, and per-day edit and request counts. Projects are keyed by their
 * Durable Object id, never by their link.
 */
export class StatsStore {
  constructor(private sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      initialized INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      cards INTEGER NOT NULL,
      documents INTEGER NOT NULL,
      protected INTEGER NOT NULL
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS projects_bytes ON projects (bytes)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS days (
      day INTEGER NOT NULL,
      project TEXT NOT NULL,
      user_edits INTEGER NOT NULL,
      agent_edits INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (day, project)
    ) WITHOUT ROWID`);
  }

  /**
   * Records a project's latest size and adds its usage counts. Reports from rooms nobody made a
   * project in are dropped: older builds sent them for any id that was requested.
   */
  report(r: ProjectReport, now: number) {
    if (!r.initialized) return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('tracking_since', ?)`, String(now));
    this.sql.exec(
      `INSERT INTO projects (id, initialized, created_at, first_seen, last_seen, bytes, cards, documents, protected)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         initialized = excluded.initialized,
         created_at = excluded.created_at,
         last_seen = excluded.last_seen,
         bytes = excluded.bytes,
         cards = excluded.cards,
         documents = excluded.documents,
         protected = excluded.protected`,
      r.id,
      r.initialized ? 1 : 0,
      r.initialized ? n(r.createdAt) || now : 0,
      now,
      now,
      n(r.bytes),
      n(r.cards),
      n(r.documents),
      r.protected ? 1 : 0,
    );
    const today = dayOf(now);
    for (const [key, c] of Object.entries(r.days)) {
      const day = Number(key);
      // Ignore anything not plausibly recent: clocks agree within a Worker, so this is only a guard.
      if (!Number.isInteger(day) || day > today + 1 || day < today - RETAIN_DAYS) continue;
      this.sql.exec(
        `INSERT INTO days (day, project, user_edits, agent_edits, requests) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (day, project) DO UPDATE SET
           user_edits = user_edits + excluded.user_edits,
           agent_edits = agent_edits + excluded.agent_edits,
           requests = requests + excluded.requests`,
        day,
        r.id,
        n(c.user),
        n(c.agent),
        n(c.requests),
      );
    }
    this.sql.exec(`DELETE FROM days WHERE day < ?`, today - RETAIN_DAYS);
  }

  /** Adds an uploaded file to the media bucket's running totals. Files are never deleted, so these only grow. */
  addMedia(bytes: number) {
    const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
    this.sql.exec(`INSERT INTO meta (key, value) VALUES ('media_bytes', ?) ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + ?`, String(n), n);
    this.sql.exec(`INSERT INTO meta (key, value) VALUES ('media_files', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`);
  }

  private metaNumber(key: string): number {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? Number(row.value) || 0 : 0;
  }

  snapshot(now: number): SiteStats {
    const today = dayOf(now);
    const first = today - SERIES_DAYS + 1;
    const week = (today - 6) * DAY_MS;
    const month = (today - 29) * DAY_MS;

    const totals = this.sql
      .exec(
        `SELECT
           COUNT(*) AS rooms,
           COALESCE(SUM(initialized), 0) AS projects,
           COALESCE(SUM(CASE WHEN initialized = 0 AND first_seen >= ? THEN 1 ELSE 0 END), 0) AS empty7,
           COALESCE(SUM(CASE WHEN initialized = 1 AND created_at >= ? THEN 1 ELSE 0 END), 0) AS new7,
           COALESCE(SUM(CASE WHEN initialized = 1 AND created_at >= ? THEN 1 ELSE 0 END), 0) AS new30,
           COALESCE(SUM(protected * initialized), 0) AS protected,
           COALESCE(SUM(cards), 0) AS cards,
           COALESCE(SUM(documents), 0) AS documents,
           COALESCE(SUM(bytes), 0) AS bytes,
           COALESCE(MAX(bytes), 0) AS max_bytes
         FROM projects`,
        week,
        week,
        month,
      )
      .toArray()[0] as Record<string, number>;

    // Projects per day of creation, for the running total.
    const createdByDay = new Map<number, number>();
    let before = 0;
    for (const row of this.sql
      .exec(`SELECT created_at / ${DAY_MS} AS d, COUNT(*) AS n FROM projects WHERE initialized = 1 GROUP BY d`)
      .toArray()) {
      const d = Number(row.d);
      if (d < first) before += Number(row.n);
      else createdByDay.set(d, Number(row.n));
    }

    // Per-day counts, reaching back far enough for the first point's 30-day window.
    const activeDays = new Map<string, number[]>();
    const edits = new Map<number, number>();
    const requests = new Map<number, number>();
    const week7 = new Map<string, { edits: number; requests: number }>();
    let userEdits7 = 0;
    let agentEdits7 = 0;
    let active1 = 0;
    for (const row of this.sql
      .exec(`SELECT day, project, user_edits, agent_edits, requests FROM days WHERE day >= ?`, first - 29)
      .toArray()) {
      const day = Number(row.day);
      const project = String(row.project);
      const user = Number(row.user_edits);
      const agent = Number(row.agent_edits);
      const reqs = Number(row.requests);
      if (user + agent > 0) {
        const list = activeDays.get(project);
        if (list) list.push(day);
        else activeDays.set(project, [day]);
        if (day === today) active1++;
      }
      edits.set(day, (edits.get(day) ?? 0) + user + agent);
      requests.set(day, (requests.get(day) ?? 0) + reqs);
      if (day > today - 7) {
        userEdits7 += user;
        agentEdits7 += agent;
        const w = week7.get(project) ?? { edits: 0, requests: 0 };
        w.edits += user + agent;
        w.requests += reqs;
        week7.set(project, w);
      }
    }

    const active7 = rollingActive(activeDays, first, today, 7);
    const active30 = rollingActive(activeDays, first, today, 30);
    const series: SeriesPoint[] = [];
    let running = before;
    for (let d = first; d <= today; d++) {
      const created = createdByDay.get(d) ?? 0;
      running += created;
      series.push({
        day: d * DAY_MS,
        projects: running,
        active7: active7[d - first]!,
        active30: active30[d - first]!,
        created,
        edits: edits.get(d) ?? 0,
        requests: requests.get(d) ?? 0,
      });
    }

    const rank = (row: ProjectRow): ProjectRank => {
      const w = week7.get(row.id);
      return {
        tag: row.id.slice(0, 8),
        bytes: Number(row.bytes),
        cards: Number(row.cards),
        documents: Number(row.documents),
        edits7: w?.edits ?? 0,
        requests7: w?.requests ?? 0,
        protected: Boolean(row.protected),
      };
    };
    const columns = `id, bytes, cards, documents, protected`;
    const largest = (this.sql.exec(`SELECT ${columns} FROM projects ORDER BY bytes DESC LIMIT ${TOP}`).toArray() as ProjectRow[]).map(rank);
    const busyIds = [...week7.entries()]
      .filter(([, w]) => w.requests > 0)
      .sort((a, b) => b[1].requests - a[1].requests)
      .slice(0, TOP)
      .map(([id]) => id);
    const busyRows = busyIds.length
      ? (this.sql
          .exec(`SELECT ${columns} FROM projects WHERE id IN (${busyIds.map(() => "?").join(", ")})`, ...busyIds)
          .toArray() as ProjectRow[])
      : [];
    const busiest = busyIds
      .map((id) => busyRows.find((r) => r.id === id))
      .filter((r): r is ProjectRow => !!r)
      .map(rank);

    const since = this.sql.exec(`SELECT value FROM meta WHERE key = 'tracking_since'`).toArray()[0];
    const last = series[series.length - 1]!;
    return {
      generatedAt: now,
      trackingSince: since ? Number(since.value) : null,
      projects: totals.projects!,
      active1,
      active7: last.active7,
      active30: last.active30,
      new7: totals.new7!,
      new30: totals.new30!,
      emptyRooms: totals.rooms! - totals.projects!,
      emptyRooms7: totals.empty7!,
      protected: totals.protected!,
      cards: totals.cards!,
      documents: totals.documents!,
      bytes: totals.bytes!,
      maxBytes: totals.max_bytes!,
      mediaBytes: this.metaNumber("media_bytes"),
      mediaFiles: this.metaNumber("media_files"),
      userEdits7: userEdits7,
      agentEdits7: agentEdits7,
      requests1: requests.get(today) ?? 0,
      requests7: [...requests.entries()].filter(([d]) => d > today - 7).reduce((sum, [, n]) => sum + n, 0),
      series,
      largest,
      busiest,
    };
  }
}
