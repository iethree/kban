import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import type {
  CanUseTool,
  HookCallbackMatcher,
  HookEvent,
  Options,
  PermissionMode as SdkPermissionMode,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { cliModel, codexModel, type EffortLevel, type ModelOption } from "../../ipc/models";
import { appToolsOf, type AppTool } from "./mcp";
import { ASK_USER_QUESTION } from "../../ipc/questions";

/**
 * Codex sessions, the way t3code runs them: the Codex CLI's app server (`codex app-server`, JSON-RPC
 * over stdio) runs each session's thread, and what it reports is translated into the Agent SDK's
 * message shapes. So the runtime, the chat, approvals and the tool log treat a Codex session like a
 * Claude Code one. The app's own tools (the board's) are offered to Codex as dynamic tools, which
 * the app runs when Codex calls them.
 */

// ---------------------------------------------------------------------------------------------
// The app server's process and its JSON-RPC

/** A running `codex app-server`, line by line; tests pass a fake. */
export interface CodexProcess {
  write(line: string): void;
  onLine(fn: (line: string) => void): void;
  /** Called once, when it exits; `detail` is the end of what it wrote to stderr. */
  onExit(fn: (code: number | null, detail: string) => void): void;
  kill(): void;
}

export type SpawnCodex = (path: string, options: { cwd: string; env: Record<string, string | undefined> }) => CodexProcess;

export const spawnCodex: SpawnCodex = (path, { cwd, env }) => {
  const child = spawn(path, ["app-server"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = new Set<(line: string) => void>();
  const exits = new Set<(code: number | null, detail: string) => void>();
  let buffer = "";
  let stderr = "";
  let exited = false;
  const exit = (code: number | null, detail: string) => {
    if (exited) return;
    exited = true;
    for (const fn of exits) fn(code, detail);
  };
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) for (const fn of lines) fn(line);
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin!.on("error", () => {});
  child.on("error", (err) => exit(null, err.message));
  child.on("exit", (code) => exit(code, stderr.trim()));
  return {
    write: (line) => {
      if (child.stdin!.writable) child.stdin!.write(`${line}\n`);
    },
    onLine: (fn) => void lines.add(fn),
    onExit: (fn) => void exits.add(fn),
    kill: () => {
      if (!exited) child.kill();
    },
  };
};

type Json = Record<string, any>;

/** JSON-RPC with one app server: requests both ways, and its notifications. */
export class CodexRpc {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  private exitError: Error | null = null;
  onNotification: (method: string, params: Json) => void = () => {};
  /** Answers the app server's requests (approvals, tool calls); a throw answers with an error. */
  onRequest: (method: string, params: Json) => Promise<unknown> = async (method) => {
    throw new Error(`kban doesn't handle ${method}.`);
  };
  onExit: (error: Error) => void = () => {};

  constructor(private readonly proc: CodexProcess) {
    proc.onLine((line) => this.receive(line));
    proc.onExit((code, detail) => {
      this.exitError = new Error(detail ? `Codex stopped: ${lastLines(detail)}` : `Codex stopped${code === null ? "" : ` (exit code ${code})`}.`);
      for (const p of this.pending.values()) p.reject(this.exitError);
      this.pending.clear();
      this.onExit(this.exitError);
    });
  }

  request<T = Json>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.exitError) return Promise.reject(this.exitError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Codex didn't answer ${method}.`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.proc.write(JSON.stringify({ id, method, params }));
    });
  }

  notify(method: string, params?: unknown) {
    this.proc.write(JSON.stringify(params === undefined ? { method } : { method, params }));
  }

  close() {
    this.proc.kill();
  }

  private receive(line: string) {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) {
      void this.onRequest(m.method, m.params ?? {}).then(
        (result) => this.proc.write(JSON.stringify({ id: m.id, result: result ?? {} })),
        (err) => this.proc.write(JSON.stringify({ id: m.id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })),
      );
    } else if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message ?? "Codex refused the request."));
      else p.resolve(m.result);
    } else if (m.method) this.onNotification(m.method, m.params ?? {});
  }
}

const lastLines = (text: string) => text.split("\n").slice(-3).join("\n");

export async function initializeCodex(rpc: CodexRpc, clientApp: string) {
  const [name, version] = clientApp.split("/");
  await rpc.request(
    "initialize",
    { clientInfo: { name: name || "kban", title: "kban", version: version || "0" }, capabilities: { experimentalApi: true, requestAttestation: false } },
    30_000,
  );
  rpc.notify("initialized");
}

// ---------------------------------------------------------------------------------------------
// Codex's models and saved threads

/** The models the Codex CLI offers, as the pickers list them (ids "codex:<model>"). */
export async function listCodexModels(path: string, env: Record<string, string | undefined>, clientApp: string, spawnFn: SpawnCodex = spawnCodex): Promise<ModelOption[]> {
  const rpc = new CodexRpc(spawnFn(path, { cwd: homedir(), env }));
  try {
    await initializeCodex(rpc, clientApp);
    const models: ModelOption[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = await rpc.request("model/list", { cursor, includeHidden: false }, 30_000);
      for (const m of page.data ?? []) {
        const id = typeof m.model === "string" && m.model ? m.model : m.id;
        if (typeof id === "string" && !m.hidden) models.push({ id: codexModel(id), label: String(m.displayName || id), provider: "codex" });
      }
      cursor = page.nextCursor ?? null;
    } while (cursor && models.length < 200);
    return models;
  } finally {
    rpc.close();
  }
}

/**
 * The plan's 5-hour and weekly limits as Codex's app server reports them (its `account/rateLimits/read`
 * answer), through a short-lived app server that starts no thread. Null when Codex isn't signed in
 * with ChatGPT (signed out, an API key, a cloud provider): plan limits don't apply then.
 */
export async function readCodexRateLimits(path: string, env: Record<string, string | undefined>, clientApp: string, spawnFn: SpawnCodex = spawnCodex): Promise<unknown> {
  const rpc = new CodexRpc(spawnFn(path, { cwd: homedir(), env }));
  try {
    await initializeCodex(rpc, clientApp);
    const { account } = await rpc.request<Json>("account/read", { refreshToken: false }, 30_000);
    if (account?.type !== "chatgpt") return null;
    return await rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }, 30_000);
  } finally {
    rpc.close();
  }
}

/** A saved Codex thread as SDK-shaped messages, for the chat to show. `toolServer` names the server each app tool belongs to. */
export async function codexHistory(
  path: string,
  threadId: string,
  options: { env: Record<string, string | undefined>; clientApp: string; sessionId: string; toolServer: (tool: string) => string | null },
  spawnFn: SpawnCodex = spawnCodex,
): Promise<unknown[]> {
  // Codex looks up saved threads by id. Landing may already have removed the worker's worktree.
  const rpc = new CodexRpc(spawnFn(path, { cwd: homedir(), env: options.env }));
  try {
    await initializeCodex(rpc, options.clientApp);
    const { thread } = await rpc.request<Json>("thread/read", { threadId, includeTurns: true }, 30_000);
    return new CodexTranslator({ sessionId: options.sessionId, toolServer: options.toolServer }).history(thread?.turns ?? []);
  } finally {
    rpc.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Codex's items as SDK messages

type Msg = Record<string, unknown>;
type ToolCall = { id: string; name: string; input: Record<string, unknown> };
type ToolResult = { id: string; text: string; isError: boolean };

/** `/bin/zsh -lc 'git status'` → `git status`: the command Codex ran, without the shell around it. */
export function unwrapShell(command: string): string {
  const m = command.match(/^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
  if (!m) return command;
  return m[1] === "'" ? m[2]!.replace(/'\\''/g, "'") : m[2]!.replace(/\\(["\\$`])/g, "$1");
}

/** The text a change takes out and puts in, from its unified diff (or the whole text, for a new file). */
export function diffSides(diff: string): { removed: string; added: string } {
  const lines = diff.split("\n");
  if (!lines.some((l) => l.startsWith("@@"))) return { removed: "", added: diff };
  const removed: string[] = [];
  const added: string[] = [];
  let inHunk = false;
  for (const l of lines) {
    if (l.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || l.startsWith("\\")) continue;
    if (l.startsWith("-")) removed.push(l.slice(1));
    else if (l.startsWith("+")) added.push(l.slice(1));
    else if (l.startsWith(" ")) (removed.push(l.slice(1)), added.push(l.slice(1)));
  }
  return { removed: removed.join("\n"), added: added.join("\n") };
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .map((c) => (c && typeof c === "object" && typeof (c as Json).text === "string" ? (c as Json).text : ""))
        .filter(Boolean)
        .join("\n")
    : typeof content === "string"
      ? content
      : "";

/**
 * Turns Codex's notifications (live) and saved turns (history) into the Agent SDK's message shapes:
 * replies and reasoning as assistant text and thinking (streamed as they come), commands, edits and
 * tool calls as tool_use blocks with tool_result answers, and each turn's end as a result.
 */
export class CodexTranslator {
  /** Items whose tool calls were shown, so their results aren't shown without them. */
  private shown = new Set<string>();
  private usage: { input: number; output: number; window: number | null } | null = null;
  private model: string | null = null;

  constructor(private readonly opts: { sessionId: string; toolServer: (tool: string) => string | null }) {}

  setModel(model: string | null) {
    this.model = model;
  }

  /** The tool calls an item makes, as Claude Code would name them, so the chat shows them the same way. */
  toolCalls(item: Json): ToolCall[] {
    switch (item.type) {
      case "commandExecution": {
        const command = unwrapShell(String(item.command ?? ""));
        const actions: Json[] = Array.isArray(item.commandActions) ? item.commandActions : [];
        const only = actions.length === 1 ? actions[0]! : null;
        if (only?.type === "read" && only.path) return [{ id: item.id, name: "Read", input: { file_path: String(only.path), command } }];
        if (only?.type === "search") return [{ id: item.id, name: "Grep", input: { pattern: String(only.query ?? command), ...(only.path ? { path: only.path } : {}), command } }];
        return [{ id: item.id, name: "Bash", input: { command } }];
      }
      case "fileChange":
        return (Array.isArray(item.changes) ? item.changes : []).map((c: Json, i: number): ToolCall => {
          const id = `${item.id}:${i}`;
          const sides = diffSides(String(c.diff ?? ""));
          if (c.kind?.type === "add") return { id, name: "Write", input: { file_path: String(c.path), content: sides.added } };
          return { id, name: "Edit", input: { file_path: String(c.path), old_string: sides.removed, new_string: c.kind?.type === "delete" ? "" : sides.added } };
        });
      case "mcpToolCall":
        return [{ id: item.id, name: `mcp__${item.server}__${item.tool}`, input: (item.arguments ?? {}) as Record<string, unknown> }];
      case "dynamicToolCall": {
        const server = this.opts.toolServer(String(item.tool)) ?? item.namespace ?? "codex";
        return [{ id: item.id, name: `mcp__${server}__${item.tool}`, input: (item.arguments ?? {}) as Record<string, unknown> }];
      }
      case "webSearch":
        return [{ id: item.id, name: "WebSearch", input: { query: String(item.query ?? "") } }];
      case "imageView":
        return [{ id: item.id, name: "Read", input: { file_path: String(item.path ?? "") } }];
      default:
        return [];
    }
  }

  /** What an item's tool calls answered, once it has finished. */
  toolResults(item: Json): ToolResult[] {
    const failed = item.status === "failed" || item.status === "declined";
    switch (item.type) {
      case "commandExecution": {
        const output = String(item.aggregatedOutput ?? "");
        const declined = item.status === "declined" ? "The command was declined." : "";
        return [{ id: item.id, text: output || declined, isError: failed || (typeof item.exitCode === "number" && item.exitCode !== 0) }];
      }
      case "fileChange":
        return this.toolCalls(item).map((c) => ({
          id: c.id,
          text: failed ? (item.status === "declined" ? "The change was declined." : "The change failed.") : "Done.",
          isError: failed,
        }));
      case "mcpToolCall":
        return [{ id: item.id, text: item.error?.message ?? textOf(item.result?.content), isError: !!item.error || failed }];
      case "dynamicToolCall":
        return [{ id: item.id, text: textOf(item.contentItems), isError: item.success === false || failed }];
      case "webSearch":
      case "imageView":
        return [{ id: item.id, text: "", isError: failed }];
      default:
        return [];
    }
  }

  private assistant(id: string, uuid: string, content: Msg[], usage?: Msg): Msg {
    return {
      type: "assistant",
      uuid,
      session_id: this.opts.sessionId,
      parent_tool_use_id: null,
      message: { id, type: "message", role: "assistant", content, ...(this.model ? { model: this.model } : {}), ...(usage ? { usage } : {}) },
    };
  }

  private toolUses(item: Json, turnId: string): Msg[] {
    const calls = this.toolCalls(item);
    if (!calls.length) return [];
    this.shown.add(item.id);
    return [this.assistant(`tools:${item.id}`, `${turnId}/${item.id}`, calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input })))];
  }

  private stream(event: Msg): Msg {
    return { type: "stream_event", event, session_id: this.opts.sessionId, parent_tool_use_id: null, uuid: crypto.randomUUID() };
  }

  /** An item started: a reply or reasoning starts streaming; a tool call shows. */
  itemStarted(item: Json, turnId: string): Msg[] {
    if (item.type === "agentMessage" || item.type === "reasoning") {
      return [
        this.stream({ type: "message_start", message: { id: item.id } }),
        this.stream({ type: "content_block_start", index: 0, content_block: { type: item.type === "reasoning" ? "thinking" : "text" } }),
      ];
    }
    return this.toolUses(item, turnId);
  }

  /** An item finished: the whole reply or reasoning, or the tool calls' results. */
  itemCompleted(item: Json, turnId: string): Msg[] {
    const uuid = `${turnId}/${item.id}`;
    if (item.type === "agentMessage") {
      return [this.assistant(item.id, uuid, [{ type: "text", text: String(item.text ?? "") }])];
    }
    if (item.type === "reasoning") {
      const summary: string[] = Array.isArray(item.summary) ? item.summary : [];
      const content: string[] = Array.isArray(item.content) ? item.content : [];
      const thinking = (summary.length ? summary : content).join("\n\n");
      return [this.assistant(item.id, uuid, thinking.trim() ? [{ type: "thinking", thinking, signature: "" }] : [])];
    }
    if (item.type === "userMessage") {
      const text = textOf(item.content);
      return text ? [{ type: "user", uuid, session_id: this.opts.sessionId, parent_tool_use_id: null, message: { role: "user", content: text } }] : [];
    }
    const results = this.toolResults(item);
    if (!results.length) return [];
    const uses = this.shown.has(item.id) ? [] : this.toolUses(item, turnId);
    this.shown.delete(item.id);
    return [
      ...uses,
      {
        type: "user",
        uuid: `result:${uuid}`,
        session_id: this.opts.sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.text, is_error: r.isError })) },
      },
    ];
  }

  /** A turn's end, as the SDK's result. Codex doesn't say what a turn cost, so it's $0. */
  turnCompleted(turn: Json): Msg {
    const failed = turn.status === "failed";
    return {
      type: "result",
      subtype: "success",
      uuid: `result:${turn.id}`,
      session_id: this.opts.sessionId,
      is_error: failed,
      result: failed ? (turn.error?.message ?? "Codex couldn't finish the turn.") : "",
      total_cost_usd: 0,
      duration_ms: typeof turn.durationMs === "number" ? turn.durationMs : 0,
      duration_api_ms: 0,
      num_turns: 1,
      usage: {},
      ...(this.model && this.usage?.window ? { modelUsage: { [this.model]: { contextWindow: this.usage.window, inputTokens: this.usage.input } } } : {}),
      permission_denials: [],
    };
  }

  /** A live notification as messages; most notifications show nothing. */
  notification(method: string, p: Json): Msg[] {
    switch (method) {
      case "item/started":
        // The user's own message is already in the chat.
        return p.item?.type === "userMessage" ? [] : this.itemStarted(p.item ?? {}, p.turnId);
      case "item/completed":
        return p.item?.type === "userMessage" ? [] : this.itemCompleted(p.item ?? {}, p.turnId);
      case "item/agentMessage/delta":
        return p.delta ? [this.stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p.delta } })] : [];
      case "item/reasoning/summaryTextDelta":
        return p.delta ? [this.stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: p.delta } })] : [];
      case "item/reasoning/summaryPartAdded":
        return [this.stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "\n\n" } })];
      case "thread/tokenUsage/updated": {
        const last = p.tokenUsage?.last;
        if (!last) return [];
        this.usage = { input: Number(last.inputTokens) || 0, output: Number(last.outputTokens) || 0, window: p.tokenUsage.modelContextWindow ?? null };
        // An empty assistant message carries the context's size for the chat's meter.
        return [this.assistant(`usage:${p.turnId}:${crypto.randomUUID()}`, `usage:${p.turnId}`, [], { input_tokens: this.usage.input, output_tokens: this.usage.output })];
      }
      case "turn/completed":
        return [this.turnCompleted(p.turn ?? {})];
      default:
        return [];
    }
  }

  /** A saved thread's turns as messages (no results: Claude Code's transcripts don't keep them either). */
  history(turns: Json[]): Msg[] {
    return turns.flatMap((turn) => (Array.isArray(turn.items) ? turn.items : []).flatMap((item: Json) => this.itemCompleted(item, turn.id)));
  }
}

// ---------------------------------------------------------------------------------------------
// Permissions

export interface CodexPermissions {
  approvalPolicy: "untrusted" | "on-request" | "never";
  /** Who decides what Codex asks: in auto mode Codex's own reviewer (its counterpart of Claude Code's auto mode), else the user. */
  approvalsReviewer: "user" | "auto_review";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  sandboxPolicy: Json;
}

/**
 * The app's permission modes in Codex's terms. Agents may write in their folder (and the repository's
 * .git, to commit from a worktree) and use the network; Codex asks before anything else (committing,
 * too: its sandbox guards git's metadata), and the app puts those questions to the git guard, then
 * the user. In "Auto", Codex's own reviewer answers them instead of the user. "Ask" asks for anything
 * that isn't a known safe read; "Full auto" runs without a sandbox and never asks. `readOnly` for
 * agents with no tools of their own, such as the Director.
 */
export function codexPermissions(mode: SdkPermissionMode, options: { readOnly: boolean; writableRoots: string[] }): CodexPermissions {
  if (options.readOnly) return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  if (mode === "bypassPermissions") return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } };
  return {
    approvalPolicy: mode === "default" ? "untrusted" : "on-request",
    approvalsReviewer: mode === "auto" ? "auto_review" : "user",
    sandbox: "workspace-write",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: options.writableRoots, networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  };
}

/** The repository's .git folder (shared by its worktrees), so a worker in a worktree can commit. */
export function gitCommonDir(cwd: string): string[] {
  try {
    const dir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return dir ? [dir] : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// A session

/** Messages to hand out, in order, as the runtime reads them. */
class Channel<T> implements AsyncIterableIterator<T> {
  private items: T[] = [];
  private waiting: { resolve: (r: IteratorResult<T>) => void; reject: (e: Error) => void } | null = null;
  private done = false;
  private error: Error | null = null;

  push(item: T) {
    if (this.done) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w.resolve({ value: item, done: false });
    } else this.items.push(item);
  }

  end(error?: Error) {
    if (this.done) return;
    this.done = true;
    this.error = error ?? null;
    const w = this.waiting;
    this.waiting = null;
    if (w && error) w.reject(error);
    else w?.resolve({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
    if (this.done) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => (this.waiting = { resolve, reject }));
  }

  async return(): Promise<IteratorResult<T>> {
    this.end();
    return { value: undefined, done: true };
  }

  [Symbol.asyncIterator]() {
    return this;
  }
}

export interface CodexThread {
  /** The Codex thread to continue (with `fork`, to copy). */
  resume?: string | null;
  fork?: boolean;
  /** With `fork`: copy the thread only through this turn. */
  forkAtTurn?: string | null;
  /** Codex gave the session's thread its id (a new or forked thread). */
  onThread: (threadId: string) => void;
}

export interface CodexQueryParams {
  prompt: AsyncIterable<SDKUserMessage>;
  /** The options the runtime would give Claude Code; Codex uses what it can of them. */
  options: Options;
  /** The app's session id, put on the messages. */
  sessionId: string;
  executable: string;
  clientApp: string;
  thread: CodexThread;
  spawn?: SpawnCodex;
  /** Folders the sandbox lets the agent write besides its own; by default the repository's .git. */
  writableRoots?: string[];
  /** Gets Codex's `account/rateLimits/updated` notifications: the plan's limits as the session uses them. */
  onRateLimits?: (update: unknown) => void;
}

export type CodexQueryFn = (params: CodexQueryParams) => Query;

/** The id of the turn a forkable message is in (their uuids are "<turn>/<item>"). */
export const turnOfMessage = (uuid: string | null | undefined) => (uuid && uuid.includes("/") ? uuid.split("/")[0]! : null);

/**
 * A Codex session as the Agent SDK's `Query`: what the runtime reads and the calls it makes
 * (interrupt, close, model, effort and permission changes). Every message from the prompt starts a
 * turn; the next one waits for it to end.
 */
class CodexSession {
  private readonly out = new Channel<SDKMessage>();
  private readonly rpc: CodexRpc;
  private readonly translator: CodexTranslator;
  private readonly tools = new Map<string, AppTool>();
  private readonly servers = new Map<string, string>();
  private readonly fileChanges = new Map<string, Json[]>();
  private readonly aborts = new Set<AbortController>();
  private threadId: string | null = null;
  private turnId: string | null = null;
  private turnEnded: (() => void) | null = null;
  private closed = false;
  private model: string | null;
  private effort: EffortLevel | null;
  private permissions: CodexPermissions;
  private readonly readOnly: boolean;
  private readonly writableRoots: string[];

  constructor(private readonly params: CodexQueryParams) {
    const { options } = params;
    this.model = options.model ? cliModel(options.model) : null;
    this.effort = (options.effort as EffortLevel | undefined) ?? null;
    this.readOnly = Array.isArray(options.tools) && options.tools.length === 0;
    this.writableRoots = params.writableRoots ?? gitCommonDir(options.cwd ?? homedir());
    this.permissions = codexPermissions(options.permissionMode ?? "default", { readOnly: this.readOnly, writableRoots: this.writableRoots });
    for (const server of Object.values(options.mcpServers ?? {})) {
      const found = appToolsOf(server);
      if (!found) continue;
      for (const tool of found.tools) {
        this.tools.set(tool.name, tool);
        this.servers.set(tool.name, found.server);
      }
    }
    this.translator = new CodexTranslator({ sessionId: params.sessionId, toolServer: (tool) => this.servers.get(tool) ?? null });
    this.translator.setModel(this.model);
    this.rpc = new CodexRpc((params.spawn ?? spawnCodex)(params.executable, { cwd: options.cwd ?? homedir(), env: options.env ?? process.env }));
    this.rpc.onNotification = (method, p) => this.notification(method, p);
    this.rpc.onRequest = (method, p) => this.request(method, p);
    this.rpc.onExit = (err) => {
      this.turnEnded?.();
      if (!this.closed) this.finish(err);
    };
    void this.run();
  }

  // The parts of `Query` the runtime uses.

  [Symbol.asyncIterator]() {
    return this.out;
  }
  next() {
    return this.out.next();
  }
  async return() {
    this.close();
    return { value: undefined, done: true as const };
  }

  async interrupt() {
    for (const a of this.aborts) a.abort();
    if (this.threadId && this.turnId) await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 15_000).catch(() => {});
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const a of this.aborts) a.abort();
    this.turnEnded?.();
    this.rpc.close();
    this.out.end();
  }

  async setModel(model?: string) {
    this.model = model ? cliModel(model) : null;
    this.translator.setModel(this.model);
  }

  async applyFlagSettings(settings: { effortLevel?: EffortLevel | null }) {
    if ("effortLevel" in settings) this.effort = settings.effortLevel ?? null;
  }

  async setPermissionMode(mode: SdkPermissionMode) {
    this.permissions = codexPermissions(mode, { readOnly: this.readOnly, writableRoots: this.writableRoots });
  }

  // Running it.

  private finish(error?: Error) {
    this.closed = true;
    this.out.end(error);
    this.rpc.close();
  }

  private async run() {
    const { options, thread } = this.params;
    try {
      await initializeCodex(this.rpc, this.params.clientApp);
      const append = typeof options.systemPrompt === "object" && options.systemPrompt && "append" in options.systemPrompt ? options.systemPrompt.append : undefined;
      const base = {
        cwd: options.cwd ?? null,
        approvalPolicy: this.permissions.approvalPolicy,
        approvalsReviewer: this.permissions.approvalsReviewer,
        sandbox: this.permissions.sandbox,
        ...(this.model ? { model: this.model } : {}),
        ...(append ? { developerInstructions: append } : {}),
      };
      const dynamicTools = [...this.tools.values()].map((t) => ({ type: "function", name: t.name, description: t.description, inputSchema: t.inputSchema }));
      const opened: Json = thread.resume
        ? thread.fork
          ? await this.rpc.request("thread/fork", { threadId: thread.resume, ...(thread.forkAtTurn ? { lastTurnId: thread.forkAtTurn } : {}), ...base, excludeTurns: true })
          : await this.rpc.request("thread/resume", { threadId: thread.resume, ...base, excludeTurns: true })
        : await this.rpc.request("thread/start", { ...base, ...(dynamicTools.length ? { dynamicTools } : {}) });
      this.threadId = String(opened.thread.id);
      if (!this.model && typeof opened.model === "string") this.translator.setModel(opened.model);
      if (this.threadId !== thread.resume) thread.onThread(this.threadId);

      for await (const message of this.params.prompt) {
        if (this.closed) break;
        const text = textOf(message.message.content);
        const ended = new Promise<void>((resolve) => (this.turnEnded = resolve));
        try {
          const { turn }: Json = await this.rpc.request("turn/start", {
            threadId: this.threadId,
            input: [{ type: "text", text, text_elements: [] }],
            approvalPolicy: this.permissions.approvalPolicy,
            approvalsReviewer: this.permissions.approvalsReviewer,
            sandboxPolicy: this.permissions.sandboxPolicy,
            ...(this.model ? { model: this.model } : {}),
            ...(this.effort ? { effort: this.effort } : {}),
          });
          this.turnId = turn?.id ?? this.turnId;
        } catch (err) {
          if (this.closed) break;
          // A turn Codex refused (e.g. an unknown model) fails; the session waits for the next message.
          this.out.push(this.translator.turnCompleted({ id: crypto.randomUUID(), status: "failed", error: { message: err instanceof Error ? err.message : String(err) } }) as SDKMessage);
          this.turnEnded = null;
          continue;
        }
        await ended;
      }
      this.close();
    } catch (err) {
      if (!this.closed) this.finish(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private notification(method: string, p: Json) {
    if (method === "account/rateLimits/updated") return this.params.onRateLimits?.(p);
    if (p.threadId && this.threadId && p.threadId !== this.threadId) return;
    if (method === "turn/started") this.turnId = p.turn?.id ?? this.turnId;
    if (method === "item/started" && p.item?.type === "fileChange") this.fileChanges.set(p.item.id, p.item.changes ?? []);
    if (method === "item/completed" && p.item) void this.logTool(p.item);
    for (const m of this.translator.notification(method, p)) this.out.push(m as SDKMessage);
    if (method === "turn/completed") {
      this.turnId = null;
      this.turnEnded?.();
      this.turnEnded = null;
    }
  }

  /** Runs the runtime's PostToolUse hooks (its tool log) for a finished tool call. */
  private async logTool(item: Json) {
    const results = this.translator.toolResults(item);
    if (!results.length) return;
    const calls = this.translator.toolCalls(item);
    for (const call of calls) {
      const result = results.find((r) => r.id === call.id);
      const event: HookEvent = result?.isError ? "PostToolUseFailure" : "PostToolUse";
      await this.runHooks(event, call.name, {
        hook_event_name: event,
        tool_name: call.name,
        tool_input: call.input,
        tool_use_id: call.id,
        tool_response: result?.text ?? "",
        ...(event === "PostToolUseFailure" ? { error: result?.text ?? "" } : {}),
        ...(typeof item.durationMs === "number" ? { duration_ms: item.durationMs } : {}),
      }).catch(() => []);
    }
  }

  /** Runs the hooks for `event` whose matcher takes `toolName`; returns their outputs. */
  private async runHooks(event: HookEvent, toolName: string, input: Json, signal = new AbortController().signal): Promise<Json[]> {
    const matchers: HookCallbackMatcher[] = this.params.options.hooks?.[event] ?? [];
    const outputs: Json[] = [];
    for (const m of matchers) {
      if (m.matcher && !matches(m.matcher, toolName)) continue;
      for (const hook of m.hooks) {
        const output = await hook(
          { session_id: this.params.sessionId, transcript_path: "", cwd: this.params.options.cwd ?? "", ...input } as any,
          input.tool_use_id,
          { signal },
        );
        if (output) outputs.push(output as Json);
      }
    }
    return outputs;
  }

  /**
   * Whether Codex may do what it asked: the PreToolUse hooks first (the git guard, and tools that
   * never need asking), then the user through `canUseTool`.
   */
  private async decide(toolName: string, input: Record<string, unknown>, toolUseId: string): Promise<"accept" | "decline" | "cancel"> {
    const abort = new AbortController();
    this.aborts.add(abort);
    try {
      const outputs = await this.runHooks("PreToolUse", toolName, { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: input, tool_use_id: toolUseId }, abort.signal);
      const decisions = outputs.map((o) => o.hookSpecificOutput?.permissionDecision);
      if (decisions.includes("deny")) return "decline";
      if (decisions.includes("allow")) return "accept";
      const canUseTool: CanUseTool | undefined = this.params.options.canUseTool;
      if (!canUseTool) return "decline";
      const result = await canUseTool(toolName, input, { signal: abort.signal, suggestions: [], toolUseID: toolUseId, requestId: toolUseId } as unknown as Parameters<CanUseTool>[2]);
      if (result?.behavior === "allow") return "accept";
      return result?.behavior === "deny" && result.interrupt ? "cancel" : "decline";
    } finally {
      this.aborts.delete(abort);
    }
  }

  /**
   * Codex's request_user_input, asked as Claude's AskUserQuestion so the chat shows the same
   * questions: the user's answers, keyed by question text, go back keyed by question id. A
   * declined or cancelled question gets no answers.
   */
  private async askUser(p: Json): Promise<{ answers: Record<string, { answers: string[] }> }> {
    const asked: Json[] = Array.isArray(p.questions) ? p.questions : [];
    const canUseTool: CanUseTool | undefined = this.params.options.canUseTool;
    if (!asked.length || !canUseTool) return { answers: {} };
    const input = {
      questions: asked.map((q) => ({
        question: String(q.question ?? ""),
        header: String(q.header ?? ""),
        options: Array.isArray(q.options) ? q.options.map((o: Json) => ({ label: String(o.label ?? ""), description: String(o.description ?? "") })) : [],
        multiSelect: false,
        isOther: q.isOther !== false,
        isSecret: q.isSecret === true,
      })),
    };
    const abort = new AbortController();
    this.aborts.add(abort);
    try {
      const id = String(p.itemId ?? "");
      const result = await canUseTool(ASK_USER_QUESTION, input, { signal: abort.signal, suggestions: [], toolUseID: id, requestId: id } as unknown as Parameters<CanUseTool>[2]);
      if (result?.behavior !== "allow") return { answers: {} };
      const given = (result.updatedInput?.answers ?? {}) as Record<string, unknown>;
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of asked) {
        const answer = given[String(q.question ?? "")];
        if (typeof answer === "string" && answer) answers[String(q.id)] = { answers: [answer] };
      }
      return { answers };
    } finally {
      this.aborts.delete(abort);
    }
  }

  private async request(method: string, p: Json): Promise<unknown> {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const input = { command: unwrapShell(String(p.command ?? "")), ...(p.reason ? { description: String(p.reason) } : {}) };
        return { decision: await this.decide("Bash", input, String(p.itemId)) };
      }
      case "item/fileChange/requestApproval": {
        const changes = this.fileChanges.get(p.itemId) ?? [];
        const input = { file_path: String(changes[0]?.path ?? p.grantRoot ?? ""), ...(p.reason ? { description: String(p.reason) } : {}) };
        return { decision: await this.decide(changes[0]?.kind?.type === "add" ? "Write" : "Edit", input, String(p.itemId)) };
      }
      case "item/tool/call": {
        const tool = this.tools.get(String(p.tool));
        if (!tool) return { contentItems: [{ type: "inputText", text: `There's no tool called ${p.tool}.` }], success: false };
        try {
          return { contentItems: [{ type: "inputText", text: await tool.run(p.arguments) }], success: true };
        } catch (err) {
          return { contentItems: [{ type: "inputText", text: err instanceof Error ? err.message : String(err) }], success: false };
        }
      }
      case "item/tool/requestUserInput":
        return this.askUser(p);
      case "mcpServer/elicitation/request":
        return { action: "decline", content: null, _meta: null };
      default:
        throw new Error(`kban doesn't handle ${method}.`);
    }
  }
}

/** Whether a hook's matcher ("Bash", "Edit|Write", "*") takes a tool name. */
function matches(matcher: string, toolName: string): boolean {
  if (matcher === "*" || matcher === "") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

export const codexQuery: CodexQueryFn = (params) => new CodexSession(params) as unknown as Query;
