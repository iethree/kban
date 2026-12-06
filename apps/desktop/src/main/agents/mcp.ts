import { z } from "zod";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import type { BoardToolHandlers } from "./workers";
import type { SupervisorToolHandlers } from "./supervisor";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

/** The board tools as an in-process MCP server named "kban", so workers see mcp__kban__card_log and so on. */
export function boardMcpServer(sdk: typeof Sdk, handlers: BoardToolHandlers) {
  const { createSdkMcpServer, tool } = sdk;
  return createSdkMcpServer({
    name: "kban",
    version: "1.0.0",
    tools: [
      tool("card_log", "Append a progress note to your card on the kban board.", { text: z.string().min(1).max(4000) }, async (args) =>
        text(await handlers.card_log(args)),
      ),
      tool(
        "card_done",
        "Finish your card: log a short summary (include the commit hash) and move it to the done column. Call this once, after committing.",
        { summary: z.string().min(1).max(4000) },
        async (args) => text(await handlers.card_done(args)),
      ),
      tool(
        "ask_supervisor",
        "Ask the project's supervisor a question when you're blocked or need a decision about this card. Returns the answer, or says it went to the user.",
        { question: z.string().min(1).max(4000) },
        async (args) => text(await handlers.ask_supervisor(args)),
      ),
      tool(
        "request_human",
        "Ask the user something only they can decide. The question goes on the card and in the app; end your turn after calling this.",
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
    ],
  });
}
