import { expect, test } from "bun:test";
import type { Card, Doc } from "@kban/shared/types";
import type { NotificationSettings } from "../src/ipc/contract";
import { statusNotice, type AgentStatus } from "../src/ipc/status";
import { BoardNotices, cardList, openColumnIds, statusSystemNotice, type SystemNotice } from "../src/main/notifications";

const ALL_ON: NotificationSettings = { question: true, cardStarted: true, cardFinished: true, allFinished: true };

function card(n: number, title = `Card ${n}`): Card {
  return { id: `c${n}`, number: n, title, description: "", priority: "none", size: "none", assignee: "", createdAt: 0, updatedAt: 0 };
}

/** A board from its columns' card numbers, e.g. board({ todo: [1, 2], doing: [], done: [3] }). */
function board(columns: Record<string, number[]>, names: Record<string, string> = {}): Doc {
  const cards: Record<string, Card> = {};
  for (const ns of Object.values(columns)) for (const n of ns) cards[`c${n}`] = card(n);
  return {
    initialized: true,
    title: "Board title",
    description: "",
    color: "",
    columns: Object.entries(columns).map(([id, ns]) => ({ id, name: names[id] ?? DEFAULT_NAMES[id] ?? id, cardIds: ns.map((n) => `c${n}`) })),
    cards,
    documentIds: [],
    documents: {},
    nextCardNumber: 100,
    createdAt: 0,
    updatedAt: 0,
  };
}
const DEFAULT_NAMES: Record<string, string> = { backlog: "Backlog", todo: "To do", doing: "In progress", review: "Review", done: "Done" };

function setup(settings: NotificationSettings = ALL_ON) {
  const sent: SystemNotice[] = [];
  let current = settings;
  const notices = new BoardNotices({ settings: () => current, projectTitle: (id) => (id === "p1" ? "Kanban" : null), notify: (n) => sent.push(n) });
  return { notices, sent, set: (s: Partial<NotificationSettings>) => (current = { ...current, ...s }) };
}

test("a board's first version is only remembered, so connecting doesn't notify", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [2, 3] }));
  expect(sent).toEqual([]);
});

test("a card moving to in progress is a card started, naming the project and the card", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [1, 2], doing: [], done: [] }));
  notices.boardChanged("p1", board({ todo: [2], doing: [1], done: [] }));
  expect(sent).toEqual([{ kind: "cardStarted", projectId: "p1", cardId: "c1", sessionId: null, title: "Card started", subtitle: "Kanban", body: "#1 Card 1" }]);
});

test("a card moving to done is a card finished; several in one update are one notification", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [4], doing: [1, 2, 3], done: [] }));
  notices.boardChanged("p1", board({ todo: [4], doing: [3], done: [1, 2] }));
  expect(sent).toEqual([{ kind: "cardFinished", projectId: "p1", cardId: null, sessionId: null, title: "2 cards finished", subtitle: "Kanban", body: "#1 Card 1 and #2 Card 2" }]);
});

test("the same board again, or other edits, don't notify again", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [2], doing: [1], done: [] }));
  notices.boardChanged("p1", board({ todo: [2], doing: [], done: [1] }));
  notices.boardChanged("p1", board({ todo: [2], doing: [], done: [1] }));
  const renamed = board({ todo: [2], doing: [], done: [1] });
  renamed.cards.c1!.title = "Renamed";
  notices.boardChanged("p1", renamed);
  expect(sent.map((n) => n.kind)).toEqual(["cardFinished"]);
});

test("cards added straight into a column, or a renamed column, aren't news", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [1], doing: [], done: [] }));
  notices.boardChanged("p1", board({ todo: [1], doing: [2], done: [3] }));
  notices.boardChanged("p1", board({ todo: [1], doing: [2], done: [3] }, { done: "Shipped" }));
  expect(sent).toEqual([]);
});

test("all cards finished: once, when the last open card reaches done, in place of card finished", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ backlog: [9], todo: [3], doing: [1, 2], done: [] }));
  notices.boardChanged("p1", board({ backlog: [9], todo: [3], doing: [2], done: [1] }));
  notices.boardChanged("p1", board({ backlog: [9], todo: [], doing: [2, 3], done: [1] }));
  notices.boardChanged("p1", board({ backlog: [9], todo: [], doing: [], done: [1, 2, 3] }));
  expect(sent.map((n) => [n.kind, n.title, n.body])).toEqual([
    ["cardFinished", "Card finished", "#1 Card 1"],
    ["cardStarted", "Card started", "#3 Card 3"],
    // Lists every card finished since the board last had nothing open; the backlog doesn't count.
    ["allFinished", "All cards finished", "#1 Card 1, #2 Card 2 and #3 Card 3"],
  ]);
  // Nothing open any more: further updates, and a backlog card going straight to done, don't repeat it.
  notices.boardChanged("p1", board({ backlog: [9], todo: [], doing: [], done: [1, 2, 3] }));
  notices.boardChanged("p1", board({ backlog: [], todo: [], doing: [], done: [1, 2, 3, 9] }));
  expect(sent.map((n) => n.kind)).toEqual(["cardFinished", "cardStarted", "allFinished", "cardFinished"]);
});

test("all cards finished fires again for the next batch, listing only that batch", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], done: [1] }));
  notices.boardChanged("p1", board({ todo: [2], doing: [], done: [1] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], done: [1, 2] }));
  expect(sent.map((n) => [n.kind, n.body, n.cardId])).toEqual([
    ["allFinished", "#1 Card 1", "c1"],
    ["allFinished", "#2 Card 2", "c2"],
  ]);
});

test("cards still in review, or deleted rather than finished, don't count as all finished", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [], doing: [1, 2], review: [], done: [] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], review: [2], done: [1] }));
  expect(sent.map((n) => n.kind)).toEqual(["cardFinished"]);
  // The last open card is deleted: nothing finished, so no notification.
  notices.boardChanged("p1", board({ todo: [], doing: [], review: [], done: [1] }));
  expect(sent.map((n) => n.kind)).toEqual(["cardFinished"]);
});

test("a card taken back out of done isn't listed when all finish", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [], doing: [1, 2], done: [] }));
  notices.boardChanged("p1", board({ todo: [], doing: [2], done: [1] }));
  notices.boardChanged("p1", board({ todo: [1], doing: [2], done: [] }));
  notices.boardChanged("p1", board({ todo: [1], doing: [], done: [2] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], done: [2, 1] }));
  expect(sent.at(-1)).toMatchObject({ kind: "allFinished", body: "#2 Card 2 and #1 Card 1" });
  expect(sent.filter((n) => n.kind === "allFinished")).toHaveLength(1);
});

test("with all finished off, the last card is a plain card finished; with both off, nothing", () => {
  const { notices, sent, set } = setup({ ...ALL_ON, allFinished: false });
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], done: [1] }));
  expect(sent.map((n) => n.kind)).toEqual(["cardFinished"]);
  set({ cardFinished: false, cardStarted: false });
  notices.boardChanged("p1", board({ todo: [], doing: [2], done: [1] }));
  notices.boardChanged("p1", board({ todo: [], doing: [], done: [1, 2] }));
  expect(sent).toHaveLength(1);
});

test("changes while a trigger is off aren't sent later when it's turned on", () => {
  const { notices, sent, set } = setup({ question: true, cardStarted: false, cardFinished: false, allFinished: false });
  notices.boardChanged("p1", board({ todo: [1], doing: [], done: [] }));
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [] }));
  set({ cardStarted: true });
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [] }));
  expect(sent).toEqual([]);
});

test("boards are watched apart; a project not in the app is named by its board's title", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [1], doing: [], done: [] }));
  notices.boardChanged("p2", board({ todo: [1], doing: [], done: [] }));
  notices.boardChanged("p2", board({ todo: [], doing: [1], done: [] }));
  expect(sent).toEqual([expect.objectContaining({ projectId: "p2", subtitle: "Board title", body: "#1 Card 1" })]);
});

test("a forgotten board starts afresh", () => {
  const { notices, sent } = setup();
  notices.boardChanged("p1", board({ todo: [1], doing: [], done: [] }));
  notices.forget("p1");
  notices.boardChanged("p1", board({ todo: [], doing: [1], done: [] }));
  expect(sent).toEqual([]);
});

test("open columns run from to-do up to done, plus in progress; a backlog before to-do doesn't count", () => {
  const cols = (names: string[]) => names.map((name, i) => ({ id: `k${i}`, name, cardIds: [] }));
  expect([...openColumnIds(cols(["Backlog", "To do", "In progress", "Review", "Done"]))]).toEqual(["k1", "k2", "k3"]);
  // No column named like to-do: the first column is to-do.
  expect([...openColumnIds(cols(["Ideas", "Doing", "Done"]))]).toEqual(["k0", "k1"]);
});

test("card lists name the first few cards, then count the rest", () => {
  const cards = [1, 2, 3, 4, 5].map((n) => card(n));
  expect(cardList(cards.slice(0, 1))).toBe("#1 Card 1");
  expect(cardList(cards.slice(0, 2))).toBe("#1 Card 1 and #2 Card 2");
  expect(cardList(cards)).toBe("#1 Card 1, #2 Card 2, #3 Card 3 and 2 more");
  expect(cardList([card(7, "  ")])).toBe("#7 (untitled)");
});

test("an agent that needs you is named by its card and project; clicking opens its session", () => {
  const base: AgentStatus = {
    sessionId: "s1",
    projectId: "p1",
    cardId: "c4",
    role: "worker",
    title: "old session title",
    state: "running",
    live: true,
    unseen: false,
    needs: null,
    error: null,
    changedAt: 0,
  };
  const asking: AgentStatus = { ...base, state: "needs-you", needs: { approvals: [], question: "Which database?", askedAt: 1, reason: null } };
  const notice = statusNotice(base, asking)!;
  expect(statusSystemNotice(notice, "Kanban", card(4, "Fix login"))).toEqual({
    kind: "question",
    projectId: "p1",
    cardId: "c4",
    sessionId: "s1",
    title: "#4 Fix login needs you",
    subtitle: "Kanban",
    body: "Which database?",
  });
  // Without the card (its board isn't open, or a supervisor), the session's title names it.
  expect(statusSystemNotice(notice, "Kanban", null).title).toBe("old session title needs you");
  const failed = statusNotice(base, { ...base, state: "failed", error: "It broke." })!;
  expect(statusSystemNotice(failed, "Kanban", card(4, "Fix login"))).toMatchObject({ kind: "failed", title: "#4 Fix login stopped" });
});
