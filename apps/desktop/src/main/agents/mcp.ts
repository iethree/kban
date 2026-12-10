import { z } from "zod";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import type { BoardToolHandlers } from "./workers";
import type { SupervisorToolHandlers } from "./supervisor";
import type { DirectorToolHandlers } from "./director";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

/** The board tools as an in-process MCP server named "kban", so workers see mcp__kban__card_log and so on. */
export function boardMcpServer(sdk: typeof Sdk, handlers: BoardToolHandlers) {
  const { createSdkMcpServer, tool } = sdk;
  return createSdkMcpServer({
    name: "kban",
    version: "1.0.0",
    tools: [
      tool("card_log", "Post a progress note as a comment on your card on the kban board.", { text: z.string().min(1).max(4000) }, async (args) =>
        text(await handlers.card_log(args)),
      ),
      tool(
        "card_done",
        "Finish your card: comment a short summary (include the commit hash, if any) and move it to the done column. Call this once, after committing; a card that changes no files needs no commit. If people commented on the card (or edited a comment) since you last read it, it returns those comments instead of finishing: act on them, then call it again.",
        { summary: z.string().min(1).max(4000) },
        async (args) => text(await handlers.card_done(args)),
      ),
      tool(
        "card_follow_up",
        "Add a card for follow-up work only the user can do once your change lands (e.g. deploying), assigned to them, in the to-do column. Say exactly what to do in the description. Returns the new card's number.",
        { title: z.string().min(1).max(200), description: z.string().max(20000) },
        async (args) => text(await handlers.card_follow_up(args)),
      ),
      tool(
        "ask_supervisor",
        "Ask the project's supervisor a question when you're blocked or need a decision about this card. Returns the answer, or says it went to the user.",
        { question: z.string().min(1).max(4000) },
        async (args) => text(await handlers.ask_supervisor(args)),
      ),
      tool(
        "request_human",
        "Ask the user something only they can decide. The question goes on the card as a comment and in the app; end your turn after calling this.",
        { question: z.string().min(1).max(4000) },
        async (args) => text(await handlers.request_human(args)),
      ),
    ],
  });
}

/** The supervisor's tools as an in-process MCP server named "kban_supervisor". */
export function supervisorMcpServer(sdk: typeof Sdk, handlers: SupervisorToolHandlers) {
  const { createSdkMcpServer, tool } = sdk;
  const card = z.number().int().positive();
  const priority = z.enum(["none", "low", "medium", "high"]).optional();
  const size = z.enum(["none", "xs", "s", "m", "l", "xl"]).optional();
  return createSdkMcpServer({
    name: "kban_supervisor",
    version: "1.0.0",
    tools: [
      tool("board_read", "Read the board: every column and its cards, with priority, size, who claimed them and agent state.", {}, async () =>
        text(await handlers.board_read({})),
      ),
      tool("card_claim", "Claim a card for the agents without starting a worker yet.", { card }, async (args) => text(await handlers.card_claim(args))),
      tool(
        "spawn_worker",
        "Start a worker on a card. It claims the card and moves it to in progress. Refused beyond the project's worker limit or while paused.",
        { card, instructions: z.string().max(4000).optional() },
        async (args) => text(await handlers.spawn_worker(args)),
      ),
      tool("workers_status", "List this project's workers: their card, state and cost.", {}, async () => text(await handlers.workers_status({}))),
      tool("message_worker", "Send a message to the worker on a card.", { card, text: z.string().min(1).max(4000) }, async (args) =>
        text(await handlers.message_worker(args)),
      ),
      tool("stop_worker", "Stop the worker on a card.", { card }, async (args) => text(await handlers.stop_worker(args))),
      tool(
        "answer_worker",
        "Answer a question a worker asked you with ask_supervisor.",
        { card, answer: z.string().min(1).max(4000) },
        async (args) => text(await handlers.answer_worker(args)),
      ),
      tool(
        "retry_landing",
        "Have the worker on a card rebase its commit onto the branch work lands on, resolve any conflicts, and land it again. For a commit that didn't land (a conflict, tests that broke, or the branch moved). The app does the landing; each card gets a few tries before the user is asked.",
        { card },
        async (args) => text(await handlers.retry_landing(args)),
      ),
      tool(
        "card_create",
        "Add a card to the board, in the to-do column unless you name another (not done or cancelled). For work the user asked for, or a follow-up from the work; not for ideas of your own. You may start it only if the user asked for that work in a message. Returns the card's number.",
        { title: z.string().min(1).max(200), description: z.string().max(20000).optional(), column: z.string().optional(), priority, size },
        async (args) => text(await handlers.card_create(args)),
      ),
      tool(
        "card_update",
        "Change a card's title, description, priority or size, or move it to another column, named as on the board. The description replaces the old one and holds only what the task requires: put notes, answers and outcomes in card_comment. Refused for cards claimed by someone else, and for moves to done or cancelled.",
        { card, title: z.string().max(200).optional(), description: z.string().max(20000).optional(), priority, size, column: z.string().min(1).optional() },
        async (args) => text(await handlers.card_update(args)),
      ),
      tool("card_comment", "Leave a comment on a card, under your name.", { card, text: z.string().min(1).max(10000) }, async (args) =>
        text(await handlers.card_comment(args)),
      ),
    ],
  });
}

/** The Director's tools as an in-process MCP server named "kban_director". */
export function directorMcpServer(sdk: typeof Sdk, handlers: DirectorToolHandlers) {
  const { createSdkMcpServer, tool } = sdk;
  const project = z.string().min(1).describe("The project's title (or id).");
  const card = z.number().int().positive().describe("The card's number, e.g. 12 for #12.");
  const priority = z.enum(["none", "low", "medium", "high"]).optional();
  const size = z.enum(["none", "xs", "s", "m", "l", "xl"]).optional();
  return createSdkMcpServer({
    name: "kban_director",
    version: "1.0.0",
    tools: [
      tool("projects_list", "List every project with its state: supervisor, agents working, what waits for the user, cards done today and spend.", {}, async () =>
        text(await handlers.projects_list({})),
      ),
      tool("project_status", "One project in detail: its supervisor, what waits for the user, and the whole board.", { project }, async (args) =>
        text(await handlers.project_status(args)),
      ),
      tool("message_supervisor", "Send a message to a project's supervisor, e.g. what to work on next.", { project, text: z.string().min(1).max(4000) }, async (args) =>
        text(await handlers.message_supervisor(args)),
      ),
      tool("pause_project", "Pause a project's supervisor: no new cards start; running workers finish.", { project }, async (args) =>
        text(await handlers.pause_project(args)),
      ),
      tool("resume_project", "Start a project's supervisor, or let a paused one carry on.", { project }, async (args) =>
        text(await handlers.resume_project(args)),
      ),
      tool(
        "card_create",
        "Add a card to a project's board. Goes in the first column unless you name one.",
        { project, title: z.string().min(1).max(200), description: z.string().max(20000).optional(), column: z.string().optional(), priority, size },
        async (args) => text(await handlers.card_create(args)),
      ),
      tool(
        "card_update",
        "Change a card's title, description, priority or size. The description replaces the old one and holds only what the task requires, not notes or outcomes.",
        { project, card, title: z.string().max(200).optional(), description: z.string().max(20000).optional(), priority, size },
        async (args) => text(await handlers.card_update(args)),
      ),
      tool("card_move", "Move a card to another column, named as on the board.", { project, card, column: z.string().min(1) }, async (args) =>
        text(await handlers.card_move(args)),
      ),
    ],
  });
}
