import type { EffortLevel, ModelChoice, Provider } from "../../ipc/models";
import type { SqlDatabase } from "../db";
import type { LandingJournal, LandingRecord } from "./worktrees";

/**
 * Where a session is. Matches the card run states on the board: "running" is working, "needs-you"
 * is waiting for an approval or an answer, "idle" has finished its turn, "failed" stopped on an error.
 */
export type SessionState = "running" | "needs-you" | "idle" | "failed";
export type SessionRole = "worker" | "supervisor" | "director" | "chat";

export interface SessionRecord {
  id: string;
  projectId: string;
  cardId: string | null;
  role: SessionRole;
  cwd: string;
  title: string;
  state: SessionState;
  costUsd: number;
  error: string | null;
  forkedFrom: string | null;
  /** The session's own model and effort; null for its project's default. */
  model: string | null;
  effort: EffortLevel | null;
  /** The agent CLI the session runs. It's fixed when the session starts: models are offered from that CLI only. */
  provider: Provider;
  /** Codex's id for the session's thread, once it has one; null for Claude Code sessions, which use the app's id. */
  externalId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  id: string;
  project_id: string;
  card_id: string | null;
  role: SessionRole;
  cwd: string;
  title: string;
  state: SessionState;
  cost_usd: number;
  error: string | null;
  forked_from: string | null;
  model: string | null;
  effort: EffortLevel | null;
  provider: string | null;
  external_id: string | null;
  created_at: number;
  updated_at: number;
}

const toRecord = (r: Row): SessionRecord => ({
  id: r.id,
  projectId: r.project_id,
  cardId: r.card_id,
  role: r.role,
  cwd: r.cwd,
  title: r.title,
  state: r.state,
  costUsd: r.cost_usd,
  error: r.error,
  forkedFrom: r.forked_from,
  model: r.model,
  effort: r.effort,
  provider: r.provider === "codex" ? "codex" : "claude",
  externalId: r.external_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface LandingRow {
  repo: string;
  branch: string;
  path: string;
  target: string;
  start_head: string;
  commits: number;
  commit_sha: string | null;
  started_at: number;
}

/** Agent sessions on this Mac, which card each works on, what it cost and the tools it used. */
export class SessionStore implements LandingJournal {
  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  create(
    s: Omit<SessionRecord, "createdAt" | "updatedAt" | "costUsd" | "error" | "model" | "effort" | "provider" | "externalId"> &
      Partial<ModelChoice> & { costUsd?: number; provider?: Provider },
  ): SessionRecord {
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, card_id, role, cwd, title, state, cost_usd, forked_from, model, effort, provider, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.projectId, s.cardId, s.role, s.cwd, s.title, s.state, s.costUsd ?? 0, s.forkedFrom, s.model ?? null, s.effort ?? null, s.provider ?? "claude", at, at);
    return this.get(s.id)!;
  }

  get(id: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  list(filter: { projectId?: string; cardId?: string; states?: SessionState[] } = {}): SessionRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.projectId) (where.push("project_id = ?"), params.push(filter.projectId));
    if (filter.cardId) (where.push("card_id = ?"), params.push(filter.cardId));
    if (filter.states?.length) (where.push(`state IN (${filter.states.map(() => "?").join(", ")})`), params.push(...filter.states));
    const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`;
    return (this.db.prepare(sql).all(...params) as Row[]).map(toRecord);
  }

  setState(id: string, state: SessionState, error: string | null = null) {
    this.db.prepare("UPDATE sessions SET state = ?, error = ?, updated_at = ? WHERE id = ?").run(state, error, this.now(), id);
  }

  /** The user opened the session just now: it isn't unseen until it next changes. */
  markSeen(id: string) {
    this.db.prepare("UPDATE sessions SET seen_at = ? WHERE id = ?").run(this.now(), id);
  }

  /** When the user last opened the session; null for never. */
  seenAt(id: string): number | null {
    const row = this.db.prepare("SELECT seen_at FROM sessions WHERE id = ?").get(id) as { seen_at: number | null } | undefined;
    return row?.seen_at ?? null;
  }

  /** When the user last opened each session (null: never), in `projectId` if given. */
  seenTimes(filter: { projectId?: string } = {}): Map<string, number | null> {
    const rows = (
      filter.projectId
        ? this.db.prepare("SELECT id, seen_at FROM sessions WHERE project_id = ?").all(filter.projectId)
        : this.db.prepare("SELECT id, seen_at FROM sessions").all()
    ) as { id: string; seen_at: number | null }[];
    return new Map(rows.map((r) => [r.id, r.seen_at]));
  }

  /** Records `usd` spent by the session just now: a row for the day's total, and the session's own total. */
  addSpend(id: string, usd: number) {
    if (!(usd > 0)) return;
    const at = this.now();
    this.db.prepare("INSERT INTO spend (session_id, at, usd) VALUES (?, ?, ?)").run(id, at, usd);
    this.db.prepare("UPDATE sessions SET cost_usd = cost_usd + ?, updated_at = ? WHERE id = ?").run(usd, at, id);
  }

  /** The session's own model and effort; null goes back to the project's default. */
  setChoice(id: string, choice: ModelChoice) {
    this.db.prepare("UPDATE sessions SET model = ?, effort = ? WHERE id = ?").run(choice.model, choice.effort, id);
  }

  /** Codex's id for the session's thread, once Codex has started it. */
  setExternalId(id: string, externalId: string) {
    this.db.prepare("UPDATE sessions SET external_id = ? WHERE id = ?").run(externalId, id);
  }

  setTitle(id: string, title: string) {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  /** What the project's sessions have spent since `since`, by when each turn spent it. */
  spentSince(projectId: string, since: number): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(sp.usd), 0) AS total FROM spend sp JOIN sessions s ON s.id = sp.session_id WHERE s.project_id = ? AND sp.at >= ?",
      )
      .get(projectId, since) as { total: number };
    return row.total;
  }

  /** Gives the session its worktree, or none. A worktree belongs to one session: a card started again takes it over. */
  setWorktree(sessionId: string, w: StoredWorktree | null) {
    if (!w) return void this.db.prepare("DELETE FROM worktrees WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM worktrees WHERE path = ? AND session_id != ?").run(w.path, sessionId);
    this.db
      .prepare("INSERT OR REPLACE INTO worktrees (session_id, path, branch, target) VALUES (?, ?, ?, ?)")
      .run(sessionId, w.path, w.branch, w.target);
  }

  worktree(sessionId: string): StoredWorktree | null {
    return (this.db.prepare("SELECT path, branch, target FROM worktrees WHERE session_id = ?").get(sessionId) as StoredWorktree | undefined) ?? null;
  }

  /** The project's sessions' worktrees. */
  worktreesOf(projectId: string): (StoredWorktree & { sessionId: string })[] {
    return this.db
      .prepare(
        `SELECT w.session_id AS sessionId, w.path, w.branch, w.target FROM worktrees w JOIN sessions s ON s.id = w.session_id WHERE s.project_id = ?`,
      )
      .all(projectId) as (StoredWorktree & { sessionId: string })[];
  }

  /**
   * Records a worktree the app made (or picked up again) for a card, or that a worker in it was
   * started or resumed just now: its creation time is kept, its last use moves on.
   */
  trackWorktree(w: Omit<TrackedWorktree, "createdAt" | "lastUsedAt" | "landedAt" | "landedCommit">) {
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO tracked_worktrees (repo, branch, project_id, card_id, card_number, path, target, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, branch) DO UPDATE SET project_id = excluded.project_id, card_id = excluded.card_id,
           card_number = excluded.card_number, path = excluded.path, target = excluded.target,
           last_used_at = excluded.last_used_at, landed_at = NULL, landed_commit = NULL`,
      )
      .run(w.repo, w.branch, w.projectId, w.cardId, w.cardNumber, w.path, w.target, at, at);
  }

  /** A worker used the worktree on `branch` just now. */
  touchWorktree(repo: string, branch: string) {
    this.db.prepare("UPDATE tracked_worktrees SET last_used_at = ? WHERE repo = ? AND branch = ?").run(this.now(), repo, branch);
  }

  /** The work on `branch` landed as `commit`. */
  worktreeLanded(repo: string, branch: string, commit: string) {
    const at = this.now();
    this.db.prepare("UPDATE tracked_worktrees SET landed_at = ?, landed_commit = ?, last_used_at = ? WHERE repo = ? AND branch = ?").run(at, commit, at, repo, branch);
  }

  /** The worktrees the app made, in `repo` if given. */
  trackedWorktrees(repo?: string): TrackedWorktree[] {
    const rows = (
      repo
        ? this.db.prepare("SELECT * FROM tracked_worktrees WHERE repo = ? ORDER BY created_at").all(repo)
        : this.db.prepare("SELECT * FROM tracked_worktrees ORDER BY created_at").all()
    ) as TrackedRow[];
    return rows.map((r) => ({
      repo: r.repo,
      branch: r.branch,
      projectId: r.project_id,
      cardId: r.card_id,
      cardNumber: r.card_number,
      path: r.path,
      target: r.target,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      landedAt: r.landed_at,
      landedCommit: r.landed_commit,
    }));
  }

  /** Forgets a worktree once it and its branch are gone. */
  forgetWorktree(repo: string, branch: string) {
    this.db.prepare("DELETE FROM tracked_worktrees WHERE repo = ? AND branch = ?").run(repo, branch);
  }

  /** Landings under way (see LandingQueue), in `repo` if given. */
  landings(repo?: string): LandingRecord[] {
    const rows = (
      repo ? this.db.prepare("SELECT * FROM landings WHERE repo = ? ORDER BY started_at").all(repo) : this.db.prepare("SELECT * FROM landings ORDER BY started_at").all()
    ) as LandingRow[];
    return rows.map((r) => ({
      repo: r.repo,
      branch: r.branch,
      path: r.path,
      target: r.target,
      startHead: r.start_head,
      commits: r.commits,
      commit: r.commit_sha,
      startedAt: r.started_at,
    }));
  }

  saveLanding(r: LandingRecord) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO landings (repo, branch, path, target, start_head, commits, commit_sha, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.repo, r.branch, r.path, r.target, r.startHead, r.commits, r.commit, r.startedAt);
  }

  clearLanding(repo: string, branch: string) {
    this.db.prepare("DELETE FROM landings WHERE repo = ? AND branch = ?").run(repo, branch);
  }

  /** Records a card the project's supervisor created; `asked`: the user asked for that work in a message. */
  addSupervisorCard(projectId: string, cardId: string, asked: boolean) {
    this.db
      .prepare("INSERT OR REPLACE INTO supervisor_cards (project_id, card_id, asked, created_at) VALUES (?, ?, ?, ?)")
      .run(projectId, cardId, asked ? 1 : 0, this.now());
  }

  /** A card the project's supervisor created, or null if a person (or another agent) made it. */
  supervisorCard(projectId: string, cardId: string): { asked: boolean } | null {
    const row = this.db.prepare("SELECT asked FROM supervisor_cards WHERE project_id = ? AND card_id = ?").get(projectId, cardId) as { asked: number } | undefined;
    return row ? { asked: !!row.asked } : null;
  }

  logToolCall(call: { sessionId: string; toolUseId: string; tool: string; summary: string; ok: boolean; durationMs?: number }) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tool_calls (session_id, tool_use_id, tool, summary, ok, duration_ms, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(call.sessionId, call.toolUseId, call.tool, call.summary.slice(0, 500), call.ok ? 1 : 0, call.durationMs ?? null, this.now());
  }

  toolCalls(sessionId: string): { tool: string; summary: string; ok: boolean; at: number }[] {
    return (
      this.db.prepare("SELECT tool, summary, ok, at FROM tool_calls WHERE session_id = ? ORDER BY at").all(sessionId) as {
        tool: string;
        summary: string;
        ok: number;
        at: number;
      }[]
    ).map((r) => ({ ...r, ok: !!r.ok }));
  }
}

/** A worktree the app made for a card (see SessionStore.trackWorktree). */
export interface TrackedWorktree {
  repo: string;
  branch: string;
  projectId: string;
  cardId: string | null;
  cardNumber: number;
  path: string;
  target: string;
  createdAt: number;
  /** When a worker last started or resumed in it, or its work landed. */
  lastUsedAt: number;
  landedAt: number | null;
  landedCommit: string | null;
}

interface TrackedRow {
  repo: string;
  branch: string;
  project_id: string;
  card_id: string | null;
  card_number: number;
  path: string;
  target: string;
  created_at: number;
  last_used_at: number;
  landed_at: number | null;
  landed_commit: string | null;
}

export interface StoredWorktree {
  path: string;
  branch: string;
  target: string;
}

/** Start of the local day containing `now`, for daily spending limits. */
export function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
