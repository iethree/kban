import { agentStatus, sameStatus, type AgentStatus } from "../../ipc/status";
import type { AgentRuntime, Approval } from "./runtime";
import type { SessionRecord, SessionState, SessionStore } from "./store";

export type StatusListener = (next: AgentStatus, prev: AgentStatus | null) => void;

/**
 * Every session's status (see ipc/status.ts), worked out in one place from the store, the runtime's
 * live sessions, approvals and questions, and when the user last opened each session. Listeners hear
 * each change once, with the status before it, so they can tell what just happened.
 */
export class AgentStatuses {
  private listeners = new Set<StatusListener>();
  /** The last status each listener heard, by session. */
  private last = new Map<string, AgentStatus>();

  /** Sessions to work out again at the end of this tick. */
  private queued = new Set<string>();

  constructor(private readonly deps: { runtime: Pick<AgentRuntime, "on" | "isLive" | "pendingApprovals" | "question" | "questionAskedAt">; sessions: SessionStore }) {
    // The runtime reports one change as several events (an approval answered is "approval-done",
    // then "running"); they're taken together, so nobody hears the steps in between.
    deps.runtime.on((event) => {
      if (event.type === "state") this.queue(event.session.id);
      else if (event.type === "approval") this.queue(event.approval.sessionId);
      else if (event.type === "approval-done") this.queue(event.sessionId);
    });
  }

  private queue(sessionId: string) {
    if (!this.queued.size) {
      queueMicrotask(() => {
        const ids = [...this.queued];
        this.queued.clear();
        for (const id of ids) this.update(id);
      });
    }
    this.queued.add(sessionId);
  }

  on(listener: StatusListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(sessionId: string): AgentStatus | null {
    const record = this.deps.sessions.get(sessionId);
    if (!record) return null;
    return this.statusOf(record, this.approvalsBySession(), this.deps.sessions.seenAt(sessionId));
  }

  /**
   * Sessions' statuses, newest first. `states` narrows by the stored state; a session with an approval
   * waiting is stored as running or needs-you, so ask for both to find everything that needs the user.
   */
  list(filter: { projectId?: string; states?: SessionState[] } = {}): AgentStatus[] {
    const approvals = this.approvalsBySession();
    const seen = this.deps.sessions.seenTimes({ projectId: filter.projectId });
    return this.deps.sessions.list(filter).map((r) => this.statusOf(r, approvals, seen.get(r.id) ?? null));
  }

  /** The user opened the session: it's no longer unseen. Returns its status. */
  markSeen(sessionId: string): AgentStatus | null {
    if (!this.deps.sessions.get(sessionId)) return null;
    this.deps.sessions.markSeen(sessionId);
    return this.update(sessionId);
  }

  /** Works the session's status out again, and tells listeners if it changed. */
  update(sessionId: string): AgentStatus | null {
    const next = this.get(sessionId);
    if (!next) return null;
    const prev = this.last.get(sessionId) ?? null;
    if (prev && sameStatus(prev, next)) return next;
    this.last.set(sessionId, next);
    for (const listener of this.listeners) listener(next, prev);
    return next;
  }

  private statusOf(record: SessionRecord, approvals: Map<string, Approval[]>, seenAt: number | null): AgentStatus {
    const { runtime } = this.deps;
    return agentStatus({ record, live: runtime.isLive(record.id), approvals: approvals.get(record.id) ?? [], question: runtime.question(record.id), askedAt: runtime.questionAskedAt(record.id), seenAt });
  }

  private approvalsBySession(): Map<string, Approval[]> {
    const result = new Map<string, Approval[]>();
    for (const a of this.deps.runtime.pendingApprovals()) result.set(a.sessionId, [...(result.get(a.sessionId) ?? []), a]);
    return result;
  }
}
