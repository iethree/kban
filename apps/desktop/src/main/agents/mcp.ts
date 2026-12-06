import { z } from "zod";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import type { BoardToolHandlers } from "./workers";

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
