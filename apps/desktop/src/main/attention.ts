import { PROJECT_COLORS } from "@kban/shared/colors";
import { LIMITS, type Card, type Doc, type Op } from "@kban/shared/types";
import { agentState, needsYouReason, type AgentStatus } from "../ipc/status";
import type { SessionRecord } from "./agents/store";

/** Something waiting for the user: an approval, or a session that asked a question or got stuck. */
export interface AttentionItem {
  sessionId: string;
  projectId: string;
  title: string;
  /** e.g. "wants to use Bash: bun test" or "is waiting for you". */
  reason: string;
}

/**
 * What needs the user across the app, one item per session: for the dock badge and the menu bar.
 * Failed sessions stay failed, so they'd never clear the badge: they get a notification instead.
 */
export function attentionItems(statuses: AgentStatus[]): AttentionItem[] {
  return statuses
    .filter((s) => s.state === "needs-you")
    .map((s) => ({ sessionId: s.sessionId, projectId: s.projectId, title: s.title, reason: needsYouReason(s) }));
}

/**
 * Card run badges from this Mac that no longer match their session, e.g. after a crash, or a
 * session stopped while the board was offline. Returns the ops that put them right: the session's
 * real state, or no badge if the session is gone.
 */
export function staleRunOps(doc: Doc, machine: string, session: (id: string) => SessionRecord | null, isLive: (id: string) => boolean): Op[] {
  const ops: Op[] = [];
  for (const card of Object.values(doc.cards)) {
    const run = card.run;
    if (!run || run.machine !== machine) continue;
    const s = session(run.sessionId);
    if (!s) {
      ops.push({ type: "setCardRun", id: card.id, run: null });
      continue;
    }
    // A running badge for a session that isn't running here any more is stale, whatever the store says.
    const state = agentState(s, isLive(s.id));
    if (state !== run.state) ops.push({ type: "setCardRun", id: card.id, run: { state, sessionId: run.sessionId, machine: run.machine, person: run.person } });
  }
  return ops;
}

/** The label on a card whose worker asked the user a question and is waiting for the answer. */
export const INPUT_NEEDED_LABEL = "input-needed";
/** Amber, the colour the label gets unless someone has picked another. */
const INPUT_NEEDED_COLOR = PROJECT_COLORS[6];

const hasLabel = (card: Card, name: string) => (card.labels ?? []).some((l) => l.toLowerCase() === name.toLowerCase());

const withoutLabel = (card: Card, name: string): Op => ({
  type: "updateCard",
  id: card.id,
  patch: { labels: (card.labels ?? []).filter((l) => l.toLowerCase() !== name.toLowerCase()) },
});

/**
 * Keeps the card's input-needed label in step with its worker: added when the worker asks the user a
 * question (request_human, or a question the supervisor passed on, or a failed landing) and waits;
 * taken off when the session moves on (the user answered, it was stopped, or it failed).
 *
 * Waiting on a tool approval or at a spending limit doesn't add the label, and doesn't take it off:
 * after a restart a session waiting on its question is "needs-you" without the question (questions
 * aren't stored), and keeps its label until it's answered. A label someone added by hand is only
 * taken off when the card's session leaves "needs-you". A status for a session that isn't the
 * card's current one (an older run) changes nothing.
 */
export function inputNeededOps(doc: Doc, next: AgentStatus, prev: AgentStatus | null): Op[] {
  const card = next.cardId ? doc.cards[next.cardId] : undefined;
  if (!card || (card.run && card.run.sessionId !== next.sessionId)) return [];
  const has = hasLabel(card, INPUT_NEEDED_LABEL);
  if (next.state === "needs-you") {
    if (!next.needs?.question || has || (card.labels?.length ?? 0) >= LIMITS.labelsPerCard) return [];
    const ops: Op[] = [{ type: "updateCard", id: card.id, patch: { labels: [...(card.labels ?? []), INPUT_NEEDED_LABEL] } }];
    if (!doc.labelColors || !Object.hasOwn(doc.labelColors, INPUT_NEEDED_LABEL)) ops.unshift({ type: "setLabelColor", name: INPUT_NEEDED_LABEL, color: INPUT_NEEDED_COLOR });
    return ops;
  }
  // `prev` is null for a session's first status since the app opened, e.g. one answered after a restart.
  if (has && (prev === null || prev.state === "needs-you")) return [withoutLabel(card, INPUT_NEEDED_LABEL)];
  return [];
}

/**
 * Input-needed labels on cards from this Mac whose session no longer waits for the user, e.g. one
 * stopped while the board was offline. Returns the ops that take them off.
 */
export function staleInputNeededOps(doc: Doc, machine: string, session: (id: string) => SessionRecord | null, isLive: (id: string) => boolean): Op[] {
  const ops: Op[] = [];
  for (const card of Object.values(doc.cards)) {
    const run = card.run;
    if (!run || run.machine !== machine || !hasLabel(card, INPUT_NEEDED_LABEL)) continue;
    const s = session(run.sessionId);
    if (!s || agentState(s, isLive(s.id)) !== "needs-you") ops.push(withoutLabel(card, INPUT_NEEDED_LABEL));
  }
  return ops;
}

/** "$1.24 today" or "$1.24 of $5 today", for the title bar. */
export function spendLabel(spentToday: number, dailyBudget: number | null): string {
  const spent = `$${spentToday.toFixed(2)}`;
  return dailyBudget === null ? `${spent} today` : `${spent} of $${dailyBudget % 1 ? dailyBudget.toFixed(2) : dailyBudget} today`;
}
