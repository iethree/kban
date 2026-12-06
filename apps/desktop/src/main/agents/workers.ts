import type { Card, Doc, Op } from "@kban/shared/types";
import { doneColumnOf, logEntry, progressColumnOf } from "@kban/shared/workflow";
import type { DesktopProject, ProjectSettings } from "../../ipc/contract";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeError, type AgentRuntime } from "./runtime";
import type { SessionRecord, SessionStore } from "./store";

/** What a worker can do on the board, as MCP tools. Each returns the text the agent sees. */
export interface BoardToolHandlers {
  card_log(args: { text: string }): Promise<string>;
  card_done(args: { summary: string }): Promise<string>;
  ask_supervisor(args: { question: string }): Promise<string>;
  request_human(args: { question: string }): Promise<string>;
}

/** The board as a worker sees it: the live document and a way to change it. */
export interface BoardAccess {
  doc(projectId: string): Doc | null;
  online(projectId: string): boolean;
  dispatch(projectId: string, op: Op): void;
}

export interface WorkerDeps {
  runtime: AgentRuntime;
  sessions: SessionStore;
  board: BoardAccess;
  project: (projectId: string) => DesktopProject | null;
  settings: (projectId: string) => ProjectSettings;
  /** The agent's name on the board, e.g. "claude". */
  agentName: string;
  /** Who runs this Mac, and its name, shown on the card's run badge. */
  person: string;
  machine: string;
  /** Wraps the handlers as an in-process MCP server for the SDK. */
  mcpServer: (handlers: BoardToolHandlers) => McpServerConfig;
  /** Set by the supervisor, when one runs; otherwise questions go to the user. */
  askSupervisor?: (projectId: string, cardId: string, question: string) => Promise<string>;
}

export const BOARD_TOOL_NAMES = ["card_log", "card_done", "ask_supervisor", "request_human"].map((t) => `mcp__kban__${t}`);

/** Starts agents on cards and keeps each card's run badge in step with its session. */
export class CardWorkers {
  constructor(private readonly deps: WorkerDeps) {
    deps.runtime.on((event) => {
      if (event.type !== "state" || !event.session.cardId) return;
      const s = event.session;
      if (!deps.board.online(s.projectId) || !deps.board.doc(s.projectId)?.cards[s.cardId!]) return;
      deps.board.dispatch(s.projectId, {
        type: "setCardRun",
        id: s.cardId!,
        run: { state: s.state, sessionId: s.id, machine: deps.machine, person: deps.person },
      });
    });
  }

  /** The session working on the card on this Mac, if one is running. */
  activeSession(cardId: string): SessionRecord | null {
    return this.deps.sessions.list({ cardId }).find((s) => this.deps.runtime.isLive(s.id)) ?? null;
  }

  /**
   * Claims the card, moves it to the in-progress column and starts a worker on it in `cwd` (the
   * repository's main checkout unless a worktree is given). The card is the first message.
   */
  start(projectId: string, cardId: string, options: { force?: boolean; cwd?: string; extraInstructions?: string } = {}): SessionRecord {
    const { deps } = this;
    const project = deps.project(projectId);
    if (!project) throw new RuntimeError("That project isn't in the app.");
    if (!deps.board.online(projectId)) throw new RuntimeError("The board is offline. Agents start once it's back.");
    const doc = deps.board.doc(projectId);
    const card = doc?.cards[cardId];
    if (!doc || !card) throw new RuntimeError("That card isn't on the board any more.");
    const running = this.activeSession(cardId);
    if (running) return running;
    if (card.assignee && card.assignee !== deps.agentName && !options.force) {
      throw new RuntimeError(`#${card.number} is claimed by ${card.assignee}. Unassign it first, or start anyway.`);
    }

    const progress = progressColumnOf(doc.columns);
    deps.board.dispatch(projectId, { type: "claimCard", id: cardId, assignee: deps.agentName, force: true });
    const inColumn = doc.columns.find((c) => c.cardIds.includes(cardId));
    if (progress && inColumn?.id !== progress.id) deps.board.dispatch(projectId, { type: "moveCard", id: cardId, columnId: progress.id, index: 0 });

    const settings = deps.settings(projectId);
    let sessionId = "";
    const handlers = boardTools({
      ...deps,
      projectId,
      cardId,
      sessionId: () => sessionId,
    });
    const session = deps.runtime.start({
      projectId,
      cardId,
      role: "worker",
      cwd: options.cwd ?? project.repoPath,
      title: `#${card.number} ${card.title}`,
      settings,
      prompt: workerPrompt(card, doc.title),
      appendSystemPrompt: workerRules(settings, options.extraInstructions),
      extra: {
        mcpServers: { kban: deps.mcpServer(handlers) },
        // The board tools never need the user's approval.
        allowedTools: BOARD_TOOL_NAMES,
      },
    });
    sessionId = session.id;
    return session;
  }
}

/** The board tools for one worker on one card. */
export function boardTools(ctx: WorkerDeps & { projectId: string; cardId: string; sessionId: () => string }): BoardToolHandlers {
  const { board, projectId, cardId, agentName } = ctx;
  const card = () => board.doc(projectId)?.cards[cardId];
  const append = (text: string, label = "") => board.dispatch(projectId, { type: "appendToCard", id: cardId, text: logEntry(text, agentName, Date.now(), label) });
  const offline = "The board is offline, so nothing was written. Try again in a minute.";

  const askHuman = async (question: string) => {
    if (!board.online(projectId)) return offline;
    append(`**Question:** ${question}`);
    ctx.runtime.holdForUser(ctx.sessionId());
    return "Your question is on the card and in the app. End your turn now; the answer will come as your next message.";
  };

  return {
    async card_log({ text }) {
      if (!board.online(projectId)) return offline;
      if (!card()) return "The card isn't on the board any more.";
      append(text);
      return "Logged on the card.";
    },
    async card_done({ summary }) {
      if (!board.online(projectId)) return offline;
      const doc = board.doc(projectId);
      if (!doc || !card()) return "The card isn't on the board any more.";
      append(summary, "done");
      const done = doneColumnOf(doc.columns);
      if (done) board.dispatch(projectId, { type: "moveCard", id: cardId, columnId: done.id, index: 0 });
      return `Moved #${card()?.number} to ${done?.name ?? "done"}. You're finished: end your turn.`;
    },
    async ask_supervisor({ question }) {
      if (!ctx.askSupervisor) return askHuman(question);
      try {
        return await ctx.askSupervisor(projectId, cardId, question);
      } catch {
        return askHuman(question);
      }
    },
    request_human: ({ question }) => askHuman(question),
  };
}

/** The first message: the card itself. */
export function workerPrompt(card: Card, boardTitle: string): string {
  return [
    `Work on card #${card.number} on the kban board "${boardTitle}".`,
    "",
    `# ${card.title || "(untitled)"}`,
    "",
    card.description.trim() || "(No description.)",
  ].join("\n");
}

/** How a worker behaves, added to Claude Code's system prompt. */
export function workerRules(settings: ProjectSettings, extra?: string): string {
  return [
    "You are a worker started by the kban desktop app to finish one card on a kanban board.",
    "- Do only what the card asks. Read the code first, then make the change, with tests where the project has them.",
    "- Run the project's tests and type checks before you finish.",
    "- Finish with exactly one git commit for this card: stage only your changes, and don't combine it with other work.",
    settings.pushAfterLanding ? "- Push the branch after committing." : "- Don't push.",
    "- Use the card_log tool for notable progress or decisions, and card_done with a short summary (include the commit hash) when you've finished.",
    "- If you're blocked or need a decision, use ask_supervisor, or request_human for things only the user can decide, then end your turn.",
    extra ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}
