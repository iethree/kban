import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { PRIORITIES, SIZES, type Card, type Priority, type Size } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { DIRECTOR_PROJECT_ID, type DesktopProject, type ProjectSettings } from "../../ipc/contract";
import type { ModelChoice } from "../../ipc/models";
import type { ProjectOverview } from "../overview";
import { RuntimeError, type AgentRuntime } from "./runtime";
import type { SessionRecord } from "./store";
import { describeBoard, type Supervisor } from "./supervisor";
import type { BoardAccess } from "./workers";

export { DIRECTOR_PROJECT_ID };

/** The Director's tools. Each returns the text the Director sees. */
export interface DirectorToolHandlers {
  projects_list(args: Record<string, never>): Promise<string>;
  project_status(args: { project: string }): Promise<string>;
  message_supervisor(args: { project: string; text: string }): Promise<string>;
  pause_project(args: { project: string }): Promise<string>;
  resume_project(args: { project: string }): Promise<string>;
  card_create(args: { project: string; title: string; description?: string; column?: string; priority?: string; size?: string }): Promise<string>;
  card_update(args: { project: string; card: number; title?: string; description?: string; priority?: string; size?: string }): Promise<string>;
  card_move(args: { project: string; card: number; column: string }): Promise<string>;
}

export const DIRECTOR_TOOL_NAMES = [
  "projects_list",
  "project_status",
  "message_supervisor",
  "pause_project",
  "resume_project",
  "card_create",
  "card_update",
  "card_move",
].map((t) => `mcp__kban_director__${t}`);

export interface DirectorDeps {
  runtime: AgentRuntime;
  supervisor: Supervisor;
  board: BoardAccess;
  projects: () => DesktopProject[];
  overview: (projectId: string) => ProjectOverview | null;
  /** Settings for Director sessions: its permission mode and spending limits. */
  settings: () => ProjectSettings;
  /** Where Director sessions run. It has no file tools, so this only holds Claude Code's transcripts. */
  cwd: string;
  mcpServer: (handlers: DirectorToolHandlers) => McpServerConfig;
}

/**
 * One chat across every project. The Director talks to supervisors, plays and pauses projects, and
 * files or tidies cards. It never starts workers itself and can't touch any repository.
 */
export class Director {
  constructor(private readonly deps: DirectorDeps) {}

  start(options: { prompt: string; title?: string; resume?: string; fork?: boolean; resumeAt?: string } & Partial<ModelChoice>): SessionRecord {
    const { deps } = this;
    return deps.runtime.start({
      projectId: DIRECTOR_PROJECT_ID,
      role: "director",
      cwd: deps.cwd,
      title: options.title ?? "Director",
      settings: deps.settings(),
      prompt: options.prompt,
      ...(options.resume ? { resume: options.resume, fork: !!options.fork } : {}),
      ...(options.resume && options.fork && options.resumeAt ? { resumeAt: options.resumeAt } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      appendSystemPrompt: DIRECTOR_RULES,
      autoApprove: DIRECTOR_TOOL_NAMES,
      extra: {
        // No built-in tools: no files, no shell, no web.
        tools: [],
        mcpServers: { kban_director: deps.mcpServer(this.tools()) },
      },
    });
  }

  /** The Director's tools. */
  tools(): DirectorToolHandlers {
    const { deps } = this;
    const find = (ref: string): DesktopProject | string => {
      const all = deps.projects();
      const needle = ref.trim().toLowerCase();
      const hit = all.find((p) => p.id === ref) ?? all.find((p) => p.title.toLowerCase() === needle);
      if (hit) return hit;
      const partial = all.filter((p) => p.title.toLowerCase().includes(needle));
      if (partial.length === 1) return partial[0]!;
      return `There's no project "${ref}". Projects: ${all.map((p) => p.title).join(", ") || "none"}.`;
    };
    /** Runs `fn` with the project and its board, or returns why it can't. */
    const withBoard = async (ref: string, fn: (p: DesktopProject) => string | Promise<string>) => {
      const p = find(ref);
      if (typeof p === "string") return p;
      if (!deps.board.online(p.id) || !deps.board.doc(p.id)) return `${p.title}'s board is offline. Try again later.`;
      return fn(p);
    };
    const cardOf = (p: DesktopProject, n: number): Card | undefined => Object.values(deps.board.doc(p.id)?.cards ?? {}).find((c) => c.number === n);
    const columnOf = (p: DesktopProject, name: string) => {
      const columns = deps.board.doc(p.id)?.columns ?? [];
      const needle = name.trim().toLowerCase();
      return columns.find((c) => c.name.toLowerCase() === needle) ?? columns.find((c) => c.name.toLowerCase().includes(needle));
    };
    const priority = (v?: string): Priority | undefined => (PRIORITIES.includes(v as Priority) ? (v as Priority) : undefined);
    const size = (v?: string): Size | undefined => (SIZES.includes(v as Size) ? (v as Size) : undefined);

    return {
      projects_list: async () => {
        const all = deps.projects();
        if (!all.length) return "No projects in the app yet.";
        return all
          .map((p) => {
            const o = deps.overview(p.id);
            if (!o) return `- ${p.title}`;
            const bits = [`supervisor ${o.supervisor}`, `${o.running} working`, `${o.waiting} waiting for the user`, ...(o.failed ? [`${o.failed} failed`] : []), `${o.doneToday} done today`, `$${o.spentToday.toFixed(2)} today`];
            return `- ${p.title} (${o.column}${o.boardStatus === "open" ? "" : ", board offline"}): ${bits.join(", ")}`;
          })
          .join("\n");
      },
      project_status: (args) =>
        withBoard(args.project, (p) => {
          const o = deps.overview(p.id);
          const waiting = o?.needsYou.length ? ["", "Waiting for the user:", ...o.needsYou.map((n) => `- ${n.label}${n.state === "failed" ? " (failed)" : ""}`)] : [];
          return [`Supervisor: ${deps.supervisor.state(p.id).status}. ${o?.running ?? 0} agents working.`, ...waiting, "", describeBoard(deps.board.doc(p.id)!)].join("\n");
        }),
      message_supervisor: async ({ project, text }) => {
        const p = find(project);
        if (typeof p === "string") return p;
        const { status, sessionId } = deps.supervisor.state(p.id);
        if (status === "stopped" || !sessionId || !deps.runtime.isLive(sessionId)) {
          return `${p.title}'s supervisor isn't running. Use resume_project to start it, then message it.`;
        }
        try {
          deps.runtime.send(sessionId, `From the director: ${text}`);
        } catch (err) {
          // e.g. the project reached its spending limit for today.
          return `Couldn't message ${p.title}'s supervisor: ${err instanceof Error ? err.message : err}`;
        }
        return `Sent to ${p.title}'s supervisor.${status === "paused" ? " It's paused, so it won't start new cards until resumed." : ""}`;
      },
      pause_project: async ({ project }) => {
        const p = find(project);
        if (typeof p === "string") return p;
        const state = await deps.supervisor.pause(p.id);
        return state.status === "paused" ? `Paused ${p.title}. Running workers finish their cards; no new ones start.` : `${p.title}'s supervisor wasn't running.`;
      },
      resume_project: async ({ project }) => {
        const p = find(project);
        if (typeof p === "string") return p;
        try {
          deps.supervisor.play(p.id);
          return `${p.title}'s supervisor is working through the board.`;
        } catch (err) {
          return err instanceof RuntimeError ? err.message : `Couldn't start it: ${err instanceof Error ? err.message : err}`;
        }
      },
      card_create: (args) =>
        withBoard(args.project, (p) => {
          const doc = deps.board.doc(p.id)!;
          const column = args.column ? columnOf(p, args.column) : doc.columns[0];
          if (!column) return `${p.title} has no column "${args.column}". Columns: ${doc.columns.map((c) => c.name).join(", ")}.`;
          const id = newId();
          deps.board.dispatch(p.id, {
            type: "addCard",
            columnId: column.id,
            card: {
              id,
              title: args.title.trim(),
              description: args.description ?? "",
              priority: priority(args.priority) ?? "none",
              size: size(args.size) ?? "none",
              assignee: "",
            },
          });
          const added = deps.board.doc(p.id)?.cards[id];
          return `Added #${added?.number ?? "?"} ${args.title.trim()} to ${column.name} on ${p.title}.`;
        }),
      card_update: (args) =>
        withBoard(args.project, (p) => {
          const card = cardOf(p, args.card);
          if (!card) return `There's no card #${args.card} on ${p.title}.`;
          const patch = {
            ...(args.title?.trim() ? { title: args.title.trim() } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(priority(args.priority) ? { priority: priority(args.priority) } : {}),
            ...(size(args.size) ? { size: size(args.size) } : {}),
          };
          if (!Object.keys(patch).length) return "Nothing to change.";
          deps.board.dispatch(p.id, { type: "updateCard", id: card.id, patch });
          return `Updated #${card.number} on ${p.title}.`;
        }),
      card_move: (args) =>
        withBoard(args.project, (p) => {
          const card = cardOf(p, args.card);
          if (!card) return `There's no card #${args.card} on ${p.title}.`;
          const column = columnOf(p, args.column);
          if (!column) return `${p.title} has no column "${args.column}".`;
          deps.board.dispatch(p.id, { type: "moveCard", id: card.id, columnId: column.id, index: 0 });
          return `Moved #${card.number} to ${column.name}.`;
        }),
    };
  }
}

export const DIRECTOR_RULES = [
  "You are the Director in the kban desktop app: one conversation across all of the user's projects. Each project is a repository with a kanban board and a supervisor agent that starts workers on its cards.",
  "- You don't write code or start workers. You see how projects are doing, talk to their supervisors, play and pause them, and file or tidy cards.",
  "- Start with projects_list or project_status when you need to know where things stand; don't guess.",
  "- To get work done on a project, add or update cards and tell its supervisor with message_supervisor (resume_project first if it isn't running).",
  "- Only change cards when the user asks, or when it plainly follows from what they asked. Say what you changed.",
  "- Keep replies short: what's happening, what needs the user, what you did.",
].join("\n");
