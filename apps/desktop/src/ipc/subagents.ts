/**
 * The subagents an agent session spawned with its Agent (or Task) tool: what each was asked, whether
 * it is still running, what it used and what it reported. Built from the session's messages, live
 * or saved, so both the chat and the main process (for the sessions list) can read them. Pure.
 */

export type SubagentStatus = "running" | "done" | "failed" | "stopped";

export interface SubagentUsage {
  tokens: number;
  toolUses: number;
  durationMs: number;
}

export interface Subagent {
  /** The tool call that spawned it; its messages carry this as parent_tool_use_id. */
  toolUseId: string;
  /** The tool call of the subagent that spawned this one; null when the session itself did. */
  parentToolUseId: string | null;
  /** Claude Code's id for it, used by task events and hand-backs. */
  agentId?: string;
  description: string;
  agentType?: string;
  prompt?: string;
  /** Started in the background: its tool call returns at once and it reports when done. */
  background: boolean;
  status: SubagentStatus;
  usage?: SubagentUsage;
  /** The latest one-line progress, while it runs. */
  progress?: string;
  /** Its final report. */
  report?: string;
}

/** By the id of the tool call that spawned each. */
export type Subagents = Record<string, Subagent>;

export const EMPTY_SUBAGENTS: Subagents = {};

export const isAgentTool = (name: string) => name === "Agent" || name === "Task";

type Block = { type: string; [key: string]: unknown };

type AnyMessage = {
  type: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  agent_id?: string;
  message?: { content?: string | Block[] };
  task_id?: string;
  tool_use_id?: string;
  task_type?: string;
  subagent_type?: string;
  description?: string;
  prompt?: string;
  is_backgrounded?: boolean;
  skip_transcript?: boolean;
  status?: string;
  summary?: string;
  usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
  patch?: { status?: string; description?: string; error?: string; is_backgrounded?: boolean };
};

export function blocksText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: Block) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

const STATUS: Record<string, SubagentStatus> = {
  pending: "running",
  running: "running",
  paused: "running",
  completed: "done",
  failed: "failed",
  killed: "stopped",
  stopped: "stopped",
};

function update(subagents: Subagents, toolUseId: string | undefined, change: (s: Subagent) => Partial<Subagent>): Subagents {
  const current = toolUseId ? subagents[toolUseId] : undefined;
  if (!current) return subagents;
  const patch = change(current);
  const changed = (Object.keys(patch) as (keyof Subagent)[]).some((k) => patch[k] !== undefined && patch[k] !== current[k]);
  if (!changed) return subagents;
  const next = { ...current };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as Record<string, unknown>)[k] = v;
  return { ...subagents, [current.toolUseId]: next };
}

/** The subagent with this agent id (task id), if it's known. */
function byAgentId(subagents: Subagents, agentId: string | undefined): string | undefined {
  if (!agentId) return undefined;
  return Object.values(subagents).find((s) => s.agentId === agentId)?.toolUseId;
}

function usageFrom(u: AnyMessage["usage"]): SubagentUsage | undefined {
  if (!u || typeof u.total_tokens !== "number") return undefined;
  return { tokens: u.total_tokens, toolUses: u.tool_uses ?? 0, durationMs: u.duration_ms ?? 0 };
}

/** Usage as Claude Code writes it into a tool result or a task notification. */
function parseUsage(text: string): SubagentUsage | undefined {
  const num = (names: string) => {
    const match = new RegExp(`(?:${names})\\W*(\\d+)`).exec(text);
    return match ? Number(match[1]) : undefined;
  };
  const tokens = num("subagent_tokens|total_tokens");
  if (tokens === undefined) return undefined;
  return { tokens, toolUses: num("tool_uses") ?? 0, durationMs: num("duration_ms") ?? 0 };
}

const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();

/** What Claude Code tells the session about a background task, as saved in its transcript. */
export type TaskNotice =
  | { kind: "notification"; taskId?: string; toolUseId?: string; status?: SubagentStatus; summary?: string; result?: string; usage?: SubagentUsage }
  | { kind: "handback"; agentId: string; report: string };

/** The task notifications and subagent hand-backs in a user message's text, in order. */
export function parseTaskNotices(text: string): TaskNotice[] {
  const found: { at: number; notice: TaskNotice }[] = [];
  for (const match of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = match[1]!;
    const status = tag(body, "status");
    found.push({
      at: match.index,
      notice: {
        kind: "notification",
        taskId: tag(body, "task-id"),
        toolUseId: tag(body, "tool-use-id"),
        status: status ? STATUS[status] : undefined,
        summary: tag(body, "summary"),
        result: tag(body, "result"),
        usage: parseUsage(tag(body, "usage") ?? ""),
      },
    });
  }
  for (const match of text.matchAll(/<agent-message from="([^"]+)">\n?([\s\S]*?)(?:<\/agent-message>|$)/g)) {
    let body = match[2]!;
    // The harness frames a subagent's report and indents its every line.
    const marker = body.indexOf("The report follows:");
    if (marker >= 0) {
      body = body
        .slice(marker + "The report follows:".length)
        .replace(/^\n/, "")
        .split("\n")
        .map((line) => line.replace(/^ {2}/, ""))
        .join("\n");
    }
    found.push({ at: match.index, notice: { kind: "handback", agentId: match[1]!, report: body.trim() } });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.notice);
}

/** The subagent a notice is about, if it's one of these. */
export function noticeSubagent(subagents: Subagents, notice: TaskNotice): string | undefined {
  if (notice.kind === "handback") return byAgentId(subagents, notice.agentId);
  return notice.toolUseId && subagents[notice.toolUseId] ? notice.toolUseId : byAgentId(subagents, notice.taskId);
}

/** What the spawning tool call returned: the report, or a note that it went to the background. */
function fromToolResult(text: string, isError: boolean): Partial<Subagent> {
  const agentId = /agentId: (\S+)/.exec(text)?.[1];
  if (/^Async agent launched/.test(text.trimStart())) return { agentId, background: true };
  const usage = parseUsage(tag(text, "usage") ?? "");
  const cut = text.search(/\n?agentId: \S+/);
  const report = (cut >= 0 ? text.slice(0, cut) : text.replace(/<usage>[\s\S]*?<\/usage>/, "")).trim();
  return { agentId, usage, status: isError ? "failed" : "done", ...(report ? { report } : {}) };
}

/** Folds one SDK message (live or from a transcript) into what's known about the session's subagents. */
export function trackSubagents(subagents: Subagents, raw: unknown): Subagents {
  const m = raw as AnyMessage;
  if (!m || typeof m !== "object") return subagents;

  if (m.type === "assistant" && m.message) {
    let next = subagents;
    if (m.parent_tool_use_id && m.agent_id) next = update(next, m.parent_tool_use_id, (s) => (s.agentId ? {} : { agentId: m.agent_id }));
    const blocks = Array.isArray(m.message.content) ? m.message.content : [];
    for (const b of blocks) {
      if (b.type !== "tool_use" || !isAgentTool(String(b.name)) || next[String(b.id)]) continue;
      const input = (b.input ?? {}) as Record<string, unknown>;
      const str = (k: string) => (typeof input[k] === "string" && input[k] ? (input[k] as string) : undefined);
      next = {
        ...next,
        [String(b.id)]: {
          toolUseId: String(b.id),
          parentToolUseId: m.parent_tool_use_id ?? null,
          description: str("description") ?? "Subagent",
          agentType: str("subagent_type"),
          prompt: str("prompt"),
          background: input.run_in_background === true,
          status: "running",
        },
      };
    }
    return next;
  }

  if (m.type === "user" && m.message) {
    const content = m.message.content;
    if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
      let next = subagents;
      for (const b of content) {
        if (b.type !== "tool_result" || !next[String(b.tool_use_id)]) continue;
        next = update(next, String(b.tool_use_id), () => fromToolResult(blocksText(b.content), !!b.is_error));
      }
      return next;
    }
    let next = subagents;
    for (const notice of parseTaskNotices(blocksText(content))) {
      const id = noticeSubagent(next, notice);
      if (notice.kind === "handback") {
        next = update(next, id, () => ({ report: notice.report }));
        continue;
      }
      const delivered = !notice.result || /^This agent's report was delivered/.test(notice.result);
      next = update(next, id, (s) => ({
        status: notice.status,
        usage: notice.usage,
        agentId: s.agentId ?? notice.taskId,
        ...(!delivered && !s.report ? { report: notice.result } : {}),
      }));
    }
    return next;
  }

  if (m.type === "system") {
    const id = m.tool_use_id && subagents[m.tool_use_id] ? m.tool_use_id : byAgentId(subagents, m.task_id);
    switch (m.subtype) {
      case "task_started": {
        const isAgent = m.task_type === "local_agent" || !!m.subagent_type;
        if (!id && (!isAgent || !m.tool_use_id || m.skip_transcript)) return subagents;
        const next: Subagents = id
          ? subagents
          : {
              ...subagents,
              [m.tool_use_id!]: {
                toolUseId: m.tool_use_id!,
                parentToolUseId: null,
                description: m.description || "Subagent",
                agentType: m.subagent_type,
                prompt: m.prompt,
                background: !!m.is_backgrounded,
                status: "running",
              },
            };
        return update(next, id ?? m.tool_use_id, (s) => ({
          agentId: m.task_id,
          status: "running",
          background: m.is_backgrounded ?? s.background,
          agentType: s.agentType ?? m.subagent_type,
        }));
      }
      case "task_progress":
        return update(subagents, id, () => ({ usage: usageFrom(m.usage), progress: m.summary }));
      case "task_updated":
        return update(subagents, id, (s) => ({
          status: m.patch?.status ? STATUS[m.patch.status] : undefined,
          background: m.patch?.is_backgrounded ?? s.background,
          description: m.patch?.description,
        }));
      case "task_notification":
        return update(subagents, id, () => ({ status: m.status ? STATUS[m.status] : undefined, usage: usageFrom(m.usage) }));
    }
  }
  return subagents;
}

/** A session's subagents from its messages, the ones it spawned itself first, oldest first. */
export function subagentsOf(messages: unknown[]): Subagent[] {
  let subagents = EMPTY_SUBAGENTS;
  for (const m of messages) subagents = trackSubagents(subagents, m);
  return Object.values(subagents);
}

/** "12k tokens · 9 tool uses · 1m 5s" */
export function usageLabel(usage: SubagentUsage | undefined): string {
  if (!usage) return "";
  const tokens = usage.tokens >= 1000 ? `${Math.round(usage.tokens / 1000)}k` : String(usage.tokens);
  const parts = [`${tokens} tokens`, `${usage.toolUses} tool ${usage.toolUses === 1 ? "use" : "uses"}`];
  if (usage.durationMs > 0) {
    const s = Math.round(usage.durationMs / 1000);
    parts.push(s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
  }
  return parts.join(" · ");
}
