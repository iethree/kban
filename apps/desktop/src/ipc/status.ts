import type { Approval } from "../main/agents/runtime";
import type { SessionRecord, SessionRole } from "../main/agents/store";

/**
 * The one model of what an agent session is doing. The main process works it out (see
 * AgentStatuses) and broadcasts it as `agent:status`; every badge, dot, lane, list, notification and
 * toast in the app is drawn from it.
 *
 * States, and what moves a session between them:
 *
 *   running    A turn is under way. Entered on start, resume, a message from the user, or an approval answered.
 *   needs-you  Waiting for the user: a tool call to allow (`needs.approvals`), a question it asked
 *              (`needs.question`), or a limit it stopped at (`needs.reason`). Entered when an approval
 *              comes up or a turn ends that way; left when the user answers or the session stops.
 *   failed     Stopped on an error (`error`). Left when the user sends it a message or starts it again.
 *   idle       Finished its turn, or was stopped. A session the store says is running but whose process
 *              is gone (e.g. after a crash) is idle too.
 *
 * `unseen` is on top of those: a session that isn't running and changed since the user last opened
 * it. Opening it (the chat calls `agents:seen`) clears it. Supervisor sessions are never unseen: their
 * turns are the app's own bookkeeping.
 */
export type AgentState = "running" | "needs-you" | "failed" | "idle";

/** What a session that needs the user is waiting for. */
export interface NeedsYou {
  /** Tool calls waiting to be allowed or denied, oldest first. */
  approvals: Approval[];
  /** What the agent asked the user (request_human), or what it needs after a landing failed. */
  question: string | null;
  /** When it asked the question; null without one. */
  askedAt: number | null;
  /** Otherwise, why it's waiting: e.g. a spending limit or the turn limit. */
  reason: string | null;
}

export interface AgentStatus {
  sessionId: string;
  projectId: string;
  cardId: string | null;
  role: SessionRole;
  title: string;
  state: AgentState;
  /** Its process is running on this Mac. */
  live: boolean;
  /** Not running, and changed since the user last opened it. */
  unseen: boolean;
  /** With "needs-you": what it's waiting for. Null in every other state. */
  needs: NeedsYou | null;
  /** With "failed": what went wrong. */
  error: string | null;
  /** When it last changed. */
  changedAt: number;
}

/** What the main process knows about a session, to work out its status. */
export interface StatusInput {
  record: SessionRecord;
  live: boolean;
  /** Its approvals waiting for the user. */
  approvals: Approval[];
  /** The question it asked the user, while it waits for the answer. */
  question: string | null;
  /** When it asked it. */
  askedAt?: number | null;
  /** When the user last opened it; null for never. */
  seenAt: number | null;
}

/** A session's state: an approval waiting means it needs you; a stored "running" without a process is idle. */
export function agentState(record: Pick<SessionRecord, "state">, live: boolean, approvals = 0): AgentState {
  if (approvals > 0) return "needs-you";
  if (record.state === "running" && !live) return "idle";
  return record.state;
}

export function agentStatus(input: StatusInput): AgentStatus {
  const { record, live, approvals, question, askedAt = null, seenAt } = input;
  const state = agentState(record, live, approvals.length);
  return {
    sessionId: record.id,
    projectId: record.projectId,
    cardId: record.cardId,
    role: record.role,
    title: record.title,
    state,
    live,
    unseen: state !== "running" && record.role !== "supervisor" && (seenAt === null || record.updatedAt > seenAt),
    needs: state === "needs-you" ? { approvals, question, askedAt: question ? askedAt : null, reason: question ? null : record.error } : null,
    error: state === "failed" ? record.error : null,
    changedAt: record.updatedAt,
  };
}

/** Whether two statuses would look the same everywhere, so a repeat isn't broadcast. */
export function sameStatus(a: AgentStatus, b: AgentStatus): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One line on what a session waiting for the user wants, e.g. "wants to use Bash: bun test". */
export function needsYouReason(s: AgentStatus): string {
  const approval = s.needs?.approvals[0];
  // A question's summary is its text; any other's starts with the tool's name, e.g. "Bash: bun test".
  if (approval) return approval.questions ? `asks: ${approval.summary}` : `wants to use ${approval.summary}`;
  if (s.needs?.question) return `asks: ${s.needs.question}`;
  return s.needs?.reason ?? "is waiting for you";
}

/** Something worth telling the user about as it happens: a notification, or a toast in the window. */
export interface StatusNotice {
  kind: "needs-you" | "failed";
  sessionId: string;
  projectId: string;
  /** The session's card; null for sessions that aren't a card's. */
  cardId: string | null;
  /** What happened, after the session's name in the title: e.g. "needs you". */
  event: string;
  title: string;
  body: string;
}

/**
 * What to tell the user about a change from `prev` to `next`: a session that has just started
 * needing them (or wants another approval), or has just failed. Null for anything else.
 */
export function statusNotice(prev: AgentStatus | null, next: AgentStatus): StatusNotice | null {
  const at = { sessionId: next.sessionId, projectId: next.projectId, cardId: next.cardId };
  if (next.state === "failed") {
    return prev?.state === "failed" ? null : { kind: "failed", ...at, event: "stopped", title: `${next.title} stopped`, body: next.error ?? "It stopped on an error." };
  }
  if (next.state !== "needs-you" || !next.needs) return null;
  const known = new Set(prev?.needs?.approvals.map((a) => a.id));
  const fresh = next.needs.approvals.find((a) => !known.has(a.id));
  if (fresh?.questions) return { kind: "needs-you", ...at, event: "asks you", title: `${next.title} asks you`, body: fresh.summary };
  if (fresh) return { kind: "needs-you", ...at, event: "needs approval", title: `${next.title} needs approval`, body: `Wants to use ${fresh.summary}` };
  if (prev?.state === "needs-you") return null;
  return {
    kind: "needs-you",
    ...at,
    event: "needs you",
    title: `${next.title} needs you`,
    body: next.needs.question ?? next.needs.reason ?? "It asked a question or is waiting for you.",
  };
}
