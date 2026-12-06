import type { Card, Doc, Op } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { doneColumnOf, logEntry, progressColumnOf, todoColumnOf } from "@kban/shared/workflow";
import type { DesktopProject, ProjectSettings } from "../../ipc/contract";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeError, type AgentRuntime } from "./runtime";
import type { SessionRecord, SessionStore } from "./store";
import { LandingQueue, Worktrees, type LandResult, type Worktree } from "./worktrees";

/** What a worker can do on the board, as MCP tools. Each returns the text the agent sees. */
export interface BoardToolHandlers {
  card_log(args: { text: string }): Promise<string>;
  card_done(args: { summary: string }): Promise<string>;
  card_follow_up(args: { title: string; description: string }): Promise<string>;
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
  /** Lands a parallel worker's commit; one queue per repository. */
  land?: (repo: string, worktree: Worktree, settings: ProjectSettings) => Promise<LandResult>;
}

export const BOARD_TOOL_NAMES = ["card_log", "card_done", "card_follow_up", "ask_supervisor", "request_human"].map((t) => `mcp__kban__${t}`);

/** Starts agents on cards and keeps each card's run badge in step with its session. */
export class CardWorkers {
  private queues = new Map<string, LandingQueue>();

  constructor(private readonly deps: WorkerDeps) {
    deps.land ??= (repo, worktree, settings) => {
      let queue = this.queues.get(repo);
      if (!queue) this.queues.set(repo, (queue = new LandingQueue(repo)));
      return queue.land(worktree, { testCommand: settings.testCommand, push: settings.pushAfterLanding });
    };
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

  /** Where workers' ask_supervisor questions go; the supervisor sets this. */
  set askSupervisor(fn: WorkerDeps["askSupervisor"]) {
    this.deps.askSupervisor = fn;
  }

  /** The session working on the card on this Mac, if one is running. */
  activeSession(cardId: string): SessionRecord | null {
    return this.deps.sessions.list({ cardId }).find((s) => this.deps.runtime.isLive(s.id)) ?? null;
  }

  /** Workers running on this Mac for the project. */
  liveWorkers(projectId: string): SessionRecord[] {
    return this.deps.runtime.liveSessions().filter((s) => s.projectId === projectId && s.role === "worker");
  }

  /**
   * Claims the card, moves it to the in-progress column and starts a worker on it, with the card as
   * its first message. A worker on its own works in the repository's main checkout; one that starts
   * while others are running gets its own worktree, and its commit lands through the queue.
   */
  async start(projectId: string, cardId: string, options: { force?: boolean; extraInstructions?: string } = {}): Promise<SessionRecord> {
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
    const settings = deps.settings(projectId);
    const others = this.liveWorkers(projectId);
    if (others.length >= settings.maxWorkers) {
      throw new RuntimeError(`${others.length} agents are already working on this project, its limit. Raise it in Settings or wait.`);
    }
    const worktree = others.length ? await new Worktrees(project.repoPath).create(card.number, card.title) : null;

    const wiring = this.wiring(project, cardId, worktree, settings, options.extraInstructions);
    let session: SessionRecord;
    try {
      session = deps.runtime.start({
        projectId,
        cardId,
        role: "worker",
        cwd: worktree?.path ?? project.repoPath,
        title: `#${card.number} ${card.title}`,
        settings,
        prompt: workerPrompt(card, doc.title),
        ...wiring.options,
      });
    } catch (err) {
      if (worktree) await new Worktrees(project.repoPath).remove(worktree);
      throw err;
    }
    // Claimed only once the worker has started: a start that fails (budget, no Claude Code) leaves the card as it was.
    const progress = progressColumnOf(doc.columns);
    deps.board.dispatch(projectId, { type: "claimCard", id: cardId, assignee: deps.agentName, force: true });
    const inColumn = doc.columns.find((c) => c.cardIds.includes(cardId));
    if (progress && inColumn?.id !== progress.id) deps.board.dispatch(projectId, { type: "moveCard", id: cardId, columnId: progress.id, index: 0 });
    if (worktree) deps.sessions.setWorktree(session.id, worktree);
    wiring.bind(session.id);
    return session;
  }

  /**
   * Picks up a worker session again (after a restart, or when the user messages a finished one),
   * with its board tools and, if it had one, its worktree.
   */
  resume(session: SessionRecord, prompt: string): SessionRecord {
    const project = this.deps.project(session.projectId);
    if (!project || !session.cardId) throw new RuntimeError("That session's project isn't in the app.");
    const settings = this.deps.settings(session.projectId);
    const worktree = this.deps.sessions.worktree(session.id);
    const wiring = this.wiring(project, session.cardId, worktree, settings);
    wiring.bind(session.id);
    return this.deps.runtime.start({
      projectId: session.projectId,
      cwd: session.cwd,
      settings,
      resume: session.id,
      prompt,
      ...wiring.options,
    });
  }

  /** The system prompt and board tools for a worker on `cardId`, and a way to tell the tools its session. */
  private wiring(project: DesktopProject, cardId: string, worktree: Worktree | null, settings: ProjectSettings, extraInstructions?: string) {
    const { deps } = this;
    let sessionId = "";
    const handlers = boardTools({
      ...deps,
      projectId: project.id,
      cardId,
      sessionId: () => sessionId,
      land: worktree
        ? async () => {
            const result = await deps.land!(project.repoPath, worktree, deps.settings(project.id));
            if (result.ok) deps.sessions.setWorktree(sessionId, null);
            return result;
          }
        : undefined,
    });
    return {
      options: {
        appendSystemPrompt: workerRules(settings, worktree, extraInstructions),
        // The board tools never need the user's approval.
        autoApprove: BOARD_TOOL_NAMES,
        extra: {
          mcpServers: { kban: deps.mcpServer(handlers) },
        },
      },
      bind: (id: string) => {
        sessionId = id;
      },
    };
  }
}

/** The board tools for one worker on one card. */
export function boardTools(
  ctx: Omit<WorkerDeps, "land"> & {
    projectId: string;
    cardId: string;
    sessionId: () => string;
    /** For a worker in a worktree: lands its commit. */
    land?: () => Promise<LandResult>;
  },
): BoardToolHandlers {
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
    async card_done({ summary: given }) {
      let summary = given;
      if (!board.online(projectId)) return offline;
      const doc = board.doc(projectId);
      if (!doc || !card()) return "The card isn't on the board any more.";
      if (ctx.land) {
        const landed = await ctx.land();
        if (!landed.ok) {
          append(`**Landing failed:** ${landed.message}`);
          ctx.runtime.holdForUser(ctx.sessionId());
          return `Your commit didn't land: ${landed.message}\nThe user has been told. End your turn; they'll reply with what to do.`;
        }
        const pushNote = landed.pushError ? ` The push failed: ${landed.pushError}` : landed.pushed ? " Pushed." : "";
        summary = `${summary.trim()}\n\nLanded ${landed.commit.slice(0, 7)}.${pushNote}`;
      }
      append(summary, "done");
      const done = doneColumnOf(doc.columns);
      if (done) board.dispatch(projectId, { type: "moveCard", id: cardId, columnId: done.id, index: 0 });
      return `Moved #${card()?.number} to ${done?.name ?? "done"}. You're finished: end your turn.`;
    },
    async card_follow_up({ title, description }) {
      if (!board.online(projectId)) return offline;
      const doc = board.doc(projectId);
      const from = card();
      if (!doc || !from) return "The card isn't on the board any more.";
      const column = todoColumnOf(doc.columns);
      if (!column) return "The board has no columns to put a card in.";
      const id = newId();
      board.dispatch(projectId, {
        type: "addCard",
        columnId: column.id,
        card: {
          id,
          title: title.trim(),
          description: `${description.trim()}\n\nFollow-up from #${from.number} ${from.title}.`.trim(),
          priority: "none",
          size: "none",
          assignee: ctx.person,
        },
      });
      const added = board.doc(projectId)?.cards[id];
      if (!added) return "The card couldn't be added (the board may be full).";
      append(`Follow-up for ${ctx.person}: #${added.number} ${added.title}`);
      return `Added #${added.number} ${added.title} to ${column.name}, assigned to ${ctx.person}. Mention it in your card_done summary.`;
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
export function workerRules(settings: ProjectSettings, worktree: Worktree | null, extra?: string): string {
  return [
    "You are a worker started by the kban desktop app to finish one card on a kanban board.",
    "- Do only what the card asks. Read the code first, then make the change, with tests where the project has them.",
    "- Run the project's tests and type checks before you finish.",
    "- Finish with exactly one git commit for this card: stage only your changes, and don't combine it with other work.",
    worktree
      ? `- You're in a git worktree on branch ${worktree.branch}, made for this card. Commit there. Don't merge, rebase or push: when you call card_done, the app rebases your commit onto ${worktree.target}, ${settings.testCommand ? "runs the tests, " : ""}and lands it.`
      : settings.pushAfterLanding
        ? "- Push the branch after committing."
        : "- Don't push.",
    "- Use the card_log tool for notable progress or decisions, and card_done with a short summary (include the commit hash) when you've finished.",
    "- If the change needs something from the user after it lands that you can't do yourself (deploying, a release, setting a secret, running a migration against a real database, a manual check), call card_follow_up to make a card for it, assigned to them, saying exactly what to do and why. Mention the new card in your card_done summary. Don't make follow-up cards for work you could do yourself.",
    "- If you're blocked or need a decision, use ask_supervisor, or request_human for things only the user can decide, then end your turn.",
    extra ?? "",
  ]
    .filter(Boolean)
    .join("\n");
}
