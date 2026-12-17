import { z } from "zod";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import type { BoardToolHandlers } from "./workers";
import type { SupervisorToolHandlers } from "./supervisor";
import type { DirectorToolHandlers } from "./director";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

/** One of the app's own tools, as Codex takes it: a dynamic tool the app runs when Codex calls it. */
export interface AppTool {
  name: string;
  description: string;
  /** JSON Schema for its arguments. */
  inputSchema: Record<string, unknown>;
  /** Checks the arguments and runs the tool; the answer is text for the agent. */
  run: (args: unknown) => Promise<string>;
}

/**
 * The tools behind each in-process MCP server the app makes, by the server object, so a Codex
 * session given the same `mcpServers` can offer them as dynamic tools (Codex can't reach an
 * in-process MCP server). Each tool keeps its server's name, so it shows as mcp__<server>__<tool>.
 */
const appTools = new WeakMap<object, { server: string; tools: AppTool[] }>();

/** The app's own tools behind an MCP server from the options, if it's one of the app's. */
export function appToolsOf(server: unknown): { server: string; tools: AppTool[] } | null {
  return server && typeof server === "object" ? (appTools.get(server) ?? null) : null;
}

type Shape = Record<string, z.ZodType>;

/** An in-process MCP server for Claude Code, with its tools remembered for Codex (see `appToolsOf`). */
function appServer(sdk: typeof Sdk, name: string, tools: { name: string; description: string; shape: Shape; run: (args: any) => Promise<string> }[]) {
  const server = sdk.createSdkMcpServer({
    name,
    version: "1.0.0",
    tools: tools.map((t) => sdk.tool(t.name, t.description, t.shape, async (args: unknown) => text(await t.run(args)))),
  });
  appTools.set(server, {
    server: name,
    tools: tools.map((t) => {
      const schema = z.object(t.shape);
      const { $schema: _, ...inputSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
      return {
        name: t.name,
        description: t.description,
        inputSchema,
        run: async (args: unknown) => {
          const parsed = schema.safeParse(args ?? {});
          if (!parsed.success) return `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`;
          return t.run(parsed.data);
        },
      };
    }),
  });
  return server;
}

/** The board tools as an in-process MCP server named "kban", so workers see mcp__kban__card_log and so on. */
export function boardMcpServer(sdk: typeof Sdk, handlers: BoardToolHandlers) {
  return appServer(sdk, "kban", [
    { name: "card_log", description: "Post a progress note as a comment on your card on the kban board.", shape: { text: z.string().min(1).max(4000) }, run: (args) => handlers.card_log(args) },
    { name: "card_read", description: "Read your card's description and comments, marking people's comments as read. Check at the start and again before card_done.", shape: {}, run: () => handlers.card_read({}) },
    { name: "card_done", description: "Finish your card: comment a short summary (include the commit hash, if any) and move it to the done column. Call after committing and checking card_read for new comments. A card that changes no files needs no commit.", shape: { summary: z.string().min(1).max(4000) }, run: (args) => handlers.card_done(args) },
    { name: "card_follow_up", description: "Add a card for follow-up work only the user can do once your change lands (e.g. deploying), assigned to them, in the to-do column. Say exactly what to do in the description. Returns the new card's number.", shape: { title: z.string().min(1).max(200), description: z.string().max(20000) }, run: (args) => handlers.card_follow_up(args) },
    { name: "ask_supervisor", description: "Ask the project's supervisor a question when you're blocked or need a decision about this card. Returns the answer, or says it went to the user.", shape: { question: z.string().min(1).max(4000) }, run: (args) => handlers.ask_supervisor(args) },
    { name: "request_human", description: "Ask the user something only they can decide. The question goes on the card as a comment and in the app; end your turn after calling this.", shape: { question: z.string().min(1).max(4000) }, run: (args) => handlers.request_human(args) },
  ]);
}

/** The supervisor's tools as an in-process MCP server named "kban_supervisor". */
export function supervisorMcpServer(sdk: typeof Sdk, handlers: SupervisorToolHandlers) {
  const card = z.number().int().positive();
  const priority = z.enum(["none", "low", "medium", "high"]).optional();
  const size = z.enum(["none", "xs", "s", "m", "l", "xl"]).optional();
  return appServer(sdk, "kban_supervisor", [
    { name: "board_read", description: "Read the board: every column and its cards, with priority, size, who claimed them and agent state.", shape: {}, run: () => handlers.board_read({}) },
    { name: "card_read", description: "Read a card's description and comments by card number, marking people's comments as read.", shape: { card }, run: (args) => handlers.card_read(args) },
    { name: "card_claim", description: "Claim a card for the agents without starting a worker yet. Takes over someone else's claim.", shape: { card }, run: (args) => handlers.card_claim(args) },
    { name: "spawn_worker", description: "Start a worker on a card. It claims the card and moves it to in progress. Refused beyond the project's worker limit or while paused.", shape: { card, instructions: z.string().max(4000).optional() }, run: (args) => handlers.spawn_worker(args) },
    { name: "workers_status", description: "List this project's workers: their card, state and cost.", shape: {}, run: () => handlers.workers_status({}) },
    { name: "message_worker", description: "Send a message to the worker on a card.", shape: { card, text: z.string().min(1).max(4000) }, run: (args) => handlers.message_worker(args) },
    { name: "stop_worker", description: "Stop the worker on a card.", shape: { card }, run: (args) => handlers.stop_worker(args) },
    { name: "answer_worker", description: "Answer a question a worker asked you with ask_supervisor.", shape: { card, answer: z.string().min(1).max(4000) }, run: (args) => handlers.answer_worker(args) },
    { name: "retry_landing", description: "Have the worker on a card rebase its commit onto the branch work lands on, resolve any conflicts, and land it again. For a commit that didn't land (a conflict, tests that broke, or the branch moved). The app does the landing; each card gets a few tries before the user is asked.", shape: { card }, run: (args) => handlers.retry_landing(args) },
    { name: "card_create", description: "Add a card to the board, in the to-do column unless you name another. For work the user asked for, or a follow-up from the work. Returns the card's number.", shape: { title: z.string().min(1).max(200), description: z.string().max(20000).optional(), column: z.string().optional(), priority, size }, run: (args) => handlers.card_create(args) },
    { name: "card_update", description: "Change a card's title, description, priority or size, or move it to another column, named as on the board. The description replaces the old one and holds only what the task requires: put notes, answers and outcomes in card_comment.", shape: { card, title: z.string().max(200).optional(), description: z.string().max(20000).optional(), priority, size, column: z.string().min(1).optional() }, run: (args) => handlers.card_update(args) },
    { name: "card_comment", description: "Leave a comment on a card, under your name.", shape: { card, text: z.string().min(1).max(10000) }, run: (args) => handlers.card_comment(args) },
  ]);
}

/** The Director's tools as an in-process MCP server named "kban_director". */
export function directorMcpServer(sdk: typeof Sdk, handlers: DirectorToolHandlers) {
  const project = z.string().min(1).describe("The project's title (or id).");
  const card = z.number().int().positive().describe("The card's number, e.g. 12 for #12.");
  const priority = z.enum(["none", "low", "medium", "high"]).optional();
  const size = z.enum(["none", "xs", "s", "m", "l", "xl"]).optional();
  return appServer(sdk, "kban_director", [
    { name: "projects_list", description: "List every project with its state: supervisor, agents working, what waits for the user, cards done today and spend.", shape: {}, run: () => handlers.projects_list({}) },
    { name: "project_status", description: "One project in detail: its supervisor, what waits for the user, and the whole board.", shape: { project }, run: (args) => handlers.project_status(args) },
    { name: "message_supervisor", description: "Send a message to a project's supervisor, e.g. what to work on next.", shape: { project, text: z.string().min(1).max(4000) }, run: (args) => handlers.message_supervisor(args) },
    { name: "pause_project", description: "Pause a project's supervisor: no new cards start; running workers finish.", shape: { project }, run: (args) => handlers.pause_project(args) },
    { name: "resume_project", description: "Start a project's supervisor, or let a paused one carry on.", shape: { project }, run: (args) => handlers.resume_project(args) },
    { name: "card_create", description: "Add a card to a project's board. Goes in the first column unless you name one.", shape: { project, title: z.string().min(1).max(200), description: z.string().max(20000).optional(), column: z.string().optional(), priority, size }, run: (args) => handlers.card_create(args) },
    { name: "card_update", description: "Change a card's title, description, priority or size. The description replaces the old one and holds only what the task requires, not notes or outcomes.", shape: { project, card, title: z.string().max(200).optional(), description: z.string().max(20000).optional(), priority, size }, run: (args) => handlers.card_update(args) },
    { name: "card_move", description: "Move a card to another column, named as on the board.", shape: { project, card, column: z.string().min(1) }, run: (args) => handlers.card_move(args) },
  ]);
}
