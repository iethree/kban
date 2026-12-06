import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionMode as SdkPermissionMode,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, ProjectSettings } from "../../ipc/contract";
import { homedir } from "node:os";
import { applyRateLimitInfo, planFromUsageResponse, type PlanUsage } from "../../ipc/usage";
import { NO_CHOICE, normalizeChoice, normalizeEffort, normalizeModel, resolveChoice, type EffortLevel, type ModelChoice } from "../../ipc/models";
import { blockPushEnv, checkToolUse, gitProbe, type GitGuard } from "./git-guard";
import { startOfDay, type SessionRecord, type SessionRole, type SessionState, type SessionStore } from "./store";

/** `query` from the Agent SDK; tests pass a fake. */
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

/** The app's permission modes, as the SDK names them. */
export function sdkPermissionMode(mode: PermissionMode): { permissionMode: SdkPermissionMode; allowDangerouslySkipPermissions?: boolean } {
  switch (mode) {
    case "auto":
      return { permissionMode: "auto" };
    case "ask":
      return { permissionMode: "default" };
    case "acceptEdits":
      return { permissionMode: "acceptEdits" };
    case "fullAuto":
      return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
  }
}

/** A tool call waiting for the user to allow or deny it. */
export interface Approval {
  id: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Shown to the user, e.g. the command or the file. */
  summary: string;
}

export type RuntimeEvent =
  | { type: "message"; sessionId: string; message: SDKMessage }
  | { type: "state"; session: SessionRecord }
  | { type: "approval"; approval: Approval }
  | { type: "approval-done"; approvalId: string; sessionId: string }
  /** The claude.ai plan's 5-hour and weekly limits changed. */
  | { type: "plan"; plan: PlanUsage };

/** The plan's limits are read again at most this often, and when asked for after this long. */
export const PLAN_REFRESH_MS = 60_000;
export const PLAN_STALE_MS = 5 * 60_000;

export interface StartOptions {
  projectId: string;
  cardId?: string | null;
  role?: SessionRole;
  cwd: string;
  title?: string;
  /** The first message. Omit to open the session and wait for `send`. */
  prompt?: string;
  settings: ProjectSettings;
  /** Continue this session. With `fork`, continue a copy of it instead. */
  resume?: string;
  fork?: boolean;
  /** With `fork`: copy the conversation only up to this message, to try again from there. */
  resumeAt?: string;
  /** The session's own model and effort (null: the project's default). Omitted, a fork or resume keeps its original's. */
  model?: string | null;
  effort?: EffortLevel | null;
  /** Added to Claude Code's own system prompt. */
  appendSystemPrompt?: string;
  /**
   * Tools that never need the user's approval, such as the app's own MCP tools. Approved by a PreToolUse hook
   * rather than `allowedTools`, which would keep `canUseTool` from ever seeing them (and the SDK warns about that).
   */
  autoApprove?: string[];
  /**
   * Keeps a worker from pushing or changing the branch its work lands on, in every permission mode.
   * A worker started without one gets the strictest guard: no pushes, and the checked-out branch protected.
   */
  gitGuard?: GitGuard;
  /** Extra SDK options, e.g. MCP servers or subagents for the supervisor. */
  extra?: Partial<Options>;
}

/** Thrown when a session can't start; the message is for the user. */
export class RuntimeError extends Error {}

/** Messages for a session's streaming input: `send` adds one, and the SDK reads them in order. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(text: string) {
    if (this.closed) return;
    const message: SDKUserMessage = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: message, done: false });
    } else this.queue.push(message);
  }

  close() {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const next = this.queue.shift();
        if (next) return Promise.resolve({ value: next, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

interface Live {
  record: SessionRecord;
  query: Query;
  inbox: Inbox;
  /** Spent by earlier queries on this session; the SDK's totals count only this one. */
  costBase: number;
  approvals: Map<string, (result: PermissionResult) => void>;
  settings: ProjectSettings;
}

/**
 * Runs Agent SDK sessions in the main process: one long-lived `query()` per session, fed by
 * streaming input so the user, the supervisor and the Director can keep talking to it. Tool calls
 * the permission mode doesn't settle come back as approvals. Each session's state and spending are
 * stored, so the board and the title bar can show them and the app can pick up after a restart.
 */
export const CLAUDE_MISSING =
  "Claude Code isn't installed on this Mac. Install it from claude.com/claude-code, run claude in a terminal to sign in, and try again.";

export class AgentRuntime {
  private live = new Map<string, Live>();
  private pending = new Map<string, Approval>();
  /** Sessions that asked the user something: their turn ends as "needs-you", not "idle". */
  private held = new Set<string>();
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private plan: PlanUsage | null = null;
  private planRead: Promise<void> | null = null;
  private planReadAt = 0;

  constructor(
    private readonly deps: {
      query: QueryFn;
      store: SessionStore;
      /**
       * The Claude Code CLI installed on this Mac, or null when it isn't. Agents run it, so they use
       * whatever it's signed in with; the app holds no Anthropic credentials of its own.
       */
      claudeExecutable: () => string | null;
      clientApp: string;
      /** The app's default model and effort, for sessions and projects that don't pick one. */
      defaults?: () => ModelChoice;
      now?: () => number;
      newId?: () => string;
    },
  ) {}

  on(listener: (event: RuntimeEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isLive(sessionId: string) {
    return this.live.has(sessionId);
  }

  liveSessions(): SessionRecord[] {
    return [...this.live.values()].map((l) => l.record);
  }

  pendingApprovals(): Approval[] {
    return [...this.pending.values()];
  }

  /** Starts (or resumes, or forks) a session and returns its record. */
  start(options: StartOptions): SessionRecord {
    const { store } = this.deps;
    const now = this.deps.now ?? Date.now;
    const claude = this.deps.claudeExecutable();
    if (!claude) throw new RuntimeError(CLAUDE_MISSING);

    const { dailyBudgetUsd, sessionBudgetUsd } = options.settings;
    if (dailyBudgetUsd !== null && store.spentSince(options.projectId, startOfDay(now())) >= dailyBudgetUsd) {
      throw new RuntimeError(`This project has spent its $${dailyBudgetUsd} for today. Raise the limit in Settings to keep going.`);
    }

    const resuming = options.resume ? store.get(options.resume) : null;
    if (options.resume && !resuming) throw new RuntimeError("That session isn't on this Mac.");
    if (options.resume && !options.fork && this.live.has(options.resume)) throw new RuntimeError("That session is already running.");

    // A new or forked session gets its id from us, so it can be stored before the SDK starts.
    const id = options.resume && !options.fork ? options.resume : (this.deps.newId ?? (() => crypto.randomUUID()))();
    const record =
      options.resume && !options.fork
        ? store.get(id)!
        : store.create({
            id,
            projectId: options.projectId,
            cardId: options.cardId ?? resuming?.cardId ?? null,
            role: options.role ?? resuming?.role ?? "worker",
            cwd: options.cwd,
            title: options.title ?? (resuming ? `${resuming.title} (fork)` : ""),
            state: "idle",
            forkedFrom: options.fork ? (options.resume ?? null) : null,
            model: options.model !== undefined ? normalizeModel(options.model) : (resuming?.model ?? null),
            effort: options.effort !== undefined ? normalizeEffort(options.effort) : (resuming?.effort ?? null),
          });
    if (options.resume && !options.fork && (options.model !== undefined || options.effort !== undefined)) {
      store.setChoice(id, normalizeChoice({ ...(options.model !== undefined && { model: options.model }), ...(options.effort !== undefined && { effort: options.effort }) }, record));
    }
    const choice = this.choiceFor(store.get(id)!, options.settings);

    if (sessionBudgetUsd !== null && record.costUsd >= sessionBudgetUsd) {
      throw new RuntimeError(`This session has spent its $${sessionBudgetUsd} limit. Fork it or raise the limit in Settings.`);
    }

    const inbox = new Inbox();
    const approvals = new Map<string, (result: PermissionResult) => void>();

    const guard: GitGuard | null =
      options.gitGuard ?? (store.get(id)!.role === "worker" ? { root: options.cwd, base: null, worktree: false, allowPush: false } : null);
    const probe = guard ? gitProbe(guard.root) : null;
    const guardDenies = (toolName: string, input: Record<string, unknown>, cwd: string) =>
      guard ? checkToolUse(toolName, input, cwd, guard, probe!) : Promise.resolve(null);
    const guardTool: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const reason = await guardDenies(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, input.cwd || options.cwd);
      return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
    };

    const canUseTool: CanUseTool = async (toolName, input, { signal }) => {
      // The hook already refuses these; this is a second check before the user is asked.
      const denied = await guardDenies(toolName, input, options.cwd);
      if (denied) return { behavior: "deny", message: denied };
      return new Promise<PermissionResult>((resolve) => {
        const approval: Approval = { id: crypto.randomUUID(), sessionId: id, toolName, input, summary: summarizeTool(toolName, input) };
        const finish = (result: PermissionResult) => {
          if (!approvals.delete(approval.id)) return;
          this.pending.delete(approval.id);
          this.emit({ type: "approval-done", approvalId: approval.id, sessionId: id });
          if (!approvals.size) this.setState(id, "running");
          resolve(result);
        };
        approvals.set(approval.id, finish);
        this.pending.set(approval.id, approval);
        signal.addEventListener("abort", () => finish({ behavior: "deny", message: "Cancelled." }), { once: true });
        this.setState(id, "needs-you");
        this.emit({ type: "approval", approval });
      });
    };

    const logTool: HookCallback = async (input) => {
      if (input.hook_event_name === "PostToolUse" || input.hook_event_name === "PostToolUseFailure") {
        store.logToolCall({
          sessionId: id,
          toolUseId: input.tool_use_id,
          tool: input.tool_name,
          summary: summarizeTool(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>),
          ok: input.hook_event_name === "PostToolUse",
          durationMs: "duration_ms" in input ? input.duration_ms : undefined,
        });
      }
      return {};
    };

    const autoApprove = new Set(options.autoApprove);
    const approveOwnTools: HookCallback = async (input) =>
      input.hook_event_name === "PreToolUse" && autoApprove.has(input.tool_name)
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
        : {};

    const sdkOptions: Options = {
      ...options.extra,
      cwd: options.cwd,
      ...sdkPermissionMode(options.settings.permissionMode),
      canUseTool,
      includePartialMessages: true,
      hooks: {
        ...options.extra?.hooks,
        PreToolUse: [
          ...(guard ? [{ hooks: [guardTool] }] : []),
          ...(options.extra?.hooks?.PreToolUse ?? []),
          ...(autoApprove.size ? [{ hooks: [approveOwnTools] }] : []),
        ],
        PostToolUse: [...(options.extra?.hooks?.PostToolUse ?? []), { hooks: [logTool] }],
        PostToolUseFailure: [...(options.extra?.hooks?.PostToolUseFailure ?? []), { hooks: [logTool] }],
      },
      // Claude Code's own tools, prompt and project settings (CLAUDE.md), as in the terminal.
      systemPrompt: { type: "preset", preset: "claude_code", ...(options.appendSystemPrompt ? { append: options.appendSystemPrompt } : {}) },
      settingSources: ["user", "project", "local"],
      env: {
        ...process.env,
        ...(guard && !guard.allowPush ? blockPushEnv(process.env) : {}),
        CLAUDE_AGENT_SDK_CLIENT_APP: this.deps.clientApp,
      },
      ...(sessionBudgetUsd !== null ? { maxBudgetUsd: sessionBudgetUsd - record.costUsd } : {}),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      pathToClaudeCodeExecutable: claude,
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.resume && options.resumeAt ? { resumeSessionAt: options.resumeAt } : {}),
      ...(options.fork ? { forkSession: true, sessionId: id } : options.resume ? {} : { sessionId: id }),
    };

    const query = this.deps.query({ prompt: inbox, options: sdkOptions });
    const live: Live = { record, query, inbox, costBase: options.fork ? 0 : record.costUsd, approvals, settings: options.settings };
    this.live.set(id, live);
    if (options.prompt) this.send(id, options.prompt);
    else this.emitState(id);
    void this.pump(live);
    return this.live.get(id)?.record ?? store.get(id)!;
  }

  /** Sends the user's (or supervisor's) message; the session works on it after its current turn. */
  send(sessionId: string, text: string) {
    const live = this.live.get(sessionId);
    if (!live) throw new RuntimeError("That session isn't running. Resume it first.");
    live.inbox.push(text);
    this.held.delete(sessionId);
    this.setState(sessionId, "running");
  }

  /** Stops the current turn. The session stays open for the next message. */
  async interrupt(sessionId: string) {
    const live = this.live.get(sessionId);
    if (!live) return;
    for (const finish of [...live.approvals.values()]) finish({ behavior: "deny", message: "Interrupted by the user.", interrupt: true });
    await live.query.interrupt();
  }

  /** Answers an approval. `message` tells the agent why, when denying. */
  respond(approvalId: string, allow: boolean, message?: string) {
    for (const live of this.live.values()) {
      const finish = live.approvals.get(approvalId);
      if (!finish) continue;
      const approval = this.pending.get(approvalId);
      finish(allow ? { behavior: "allow", updatedInput: approval?.input ?? {} } : { behavior: "deny", message: message || "The user said no." });
      return true;
    }
    return false;
  }

  async setPermissionMode(sessionId: string, mode: PermissionMode) {
    await this.live.get(sessionId)?.query.setPermissionMode(sdkPermissionMode(mode).permissionMode);
  }

  /** The session asked the user a question: when its turn ends, it waits as "needs-you". */
  holdForUser(sessionId: string) {
    this.held.add(sessionId);
  }

  /** What the session runs with: its own choice, else its project's, else the app's. */
  choiceFor(session: SessionRecord, settings: ProjectSettings): ModelChoice {
    return resolveChoice(session, settings, this.deps.defaults?.() ?? NO_CHOICE);
  }

  /**
   * Sets the session's own model or effort (null goes back to the project's default). A running
   * session switches from its next turn.
   */
  async setModel(sessionId: string, patch: Partial<ModelChoice>): Promise<SessionRecord | null> {
    const { store } = this.deps;
    const before = store.get(sessionId);
    if (!before) return null;
    store.setChoice(sessionId, normalizeChoice(patch, before));
    this.emitState(sessionId);
    const live = this.live.get(sessionId);
    const after = store.get(sessionId)!;
    if (live) {
      const choice = this.choiceFor(after, live.settings);
      try {
        if ("model" in patch) await live.query.setModel(choice.model ?? undefined);
        if ("effort" in patch) await live.query.applyFlagSettings({ effortLevel: choice.effort });
      } catch (err) {
        // Kept for the session's next start; Claude Code refused to switch the running one.
        console.error("Couldn't switch the session's model or effort", err);
      }
    }
    return after;
  }

  /**
   * The claude.ai plan's 5-hour and weekly limits, as last read; null until they have been. When
   * they're older than PLAN_STALE_MS this reads them again, and the answer follows as a "plan" event.
   */
  planUsage(): PlanUsage | null {
    const now = (this.deps.now ?? Date.now)();
    if (!this.plan || now - this.plan.updatedAt > PLAN_STALE_MS) void this.refreshPlan();
    return this.plan;
  }

  /**
   * Asks Claude Code for the plan's limits: through a running session if there is one, else through
   * a short-lived Claude Code that sends nothing to the model. At most once per PLAN_REFRESH_MS.
   */
  refreshPlan(through?: Query): Promise<void> {
    const now = this.deps.now ?? Date.now;
    if (this.planRead) return this.planRead;
    if (now() - this.planReadAt < PLAN_REFRESH_MS) return Promise.resolve();
    this.planReadAt = now();
    const query = through ?? [...this.live.values()][0]?.query;
    this.planRead = (async () => {
      try {
        const raw = query ? await readPlan(query) : await this.readPlanAside();
        const plan = planFromUsageResponse(raw, now());
        if (plan) this.setPlan(plan);
      } catch (err) {
        // An older Claude Code, or it couldn't reach claude.ai: keep what was known.
        console.warn("Couldn't read the plan's usage limits", err);
      } finally {
        this.planRead = null;
      }
    })();
    return this.planRead;
  }

  private async readPlanAside(): Promise<unknown> {
    const claude = this.deps.claudeExecutable();
    if (!claude) return null;
    const inbox = new Inbox();
    const query = this.deps.query({
      prompt: inbox,
      options: {
        cwd: homedir(),
        pathToClaudeCodeExecutable: claude,
        persistSession: false,
        settingSources: [],
        env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: this.deps.clientApp },
      },
    });
    // Drained so the SDK keeps reading Claude Code's output, which carries the answer.
    void (async () => {
      for await (const _ of query);
    })().catch(() => {});
    try {
      return await readPlan(query);
    } finally {
      inbox.close();
      query.close();
    }
  }

  private setPlan(plan: PlanUsage | null) {
    if (!plan || plan === this.plan) return;
    this.plan = plan;
    this.emit({ type: "plan", plan });
  }

  /** Ends the session's process. It can be resumed later from its transcript. */
  stop(sessionId: string) {
    const live = this.live.get(sessionId);
    if (!live) return;
    for (const finish of [...live.approvals.values()]) finish({ behavior: "deny", message: "The session was closed.", interrupt: true });
    live.inbox.close();
    live.query.close();
    this.live.delete(sessionId);
    if (live.record.state === "running" || live.record.state === "needs-you") this.setStored(sessionId, "idle");
  }

  /** On quit: close every session but remember which were working, so `resumeInterrupted` can carry on. */
  shutdown() {
    for (const live of this.live.values()) {
      live.inbox.close();
      live.query.close();
    }
    this.live.clear();
  }

  /**
   * After a restart, sessions that were working when the app quit are resumed and told to carry on.
   * Returns the ones it resumed. `settingsFor` gives each project's current settings.
   */
  resumeInterrupted(
    settingsFor: (projectId: string) => ProjectSettings | null,
    /** Resumes sessions that need more than a plain resume, e.g. workers with their board tools. */
    resumeWith?: (session: SessionRecord, prompt: string) => SessionRecord | null,
  ): SessionRecord[] {
    const prompt = "The kban app restarted while you were working. Carry on from where you stopped.";
    const resumed: SessionRecord[] = [];
    for (const s of this.deps.store.list({ states: ["running", "needs-you"] })) {
      const settings = settingsFor(s.projectId);
      if (!settings) {
        this.deps.store.setState(s.id, "idle");
        continue;
      }
      try {
        resumed.push(resumeWith?.(s, prompt) ?? this.start({ projectId: s.projectId, cwd: s.cwd, settings, resume: s.id, prompt }));
      } catch (err) {
        this.deps.store.setState(s.id, "failed", err instanceof Error ? err.message : String(err));
      }
    }
    return resumed;
  }

  private async pump(live: Live) {
    const id = live.record.id;
    // An API error arrives on the assistant message; the turn's result then says only that it failed.
    let turnError: string | null = null;
    try {
      for await (const message of live.query) {
        this.emit({ type: "message", sessionId: id, message });
        if (message.type === "rate_limit_event") {
          this.setPlan(applyRateLimitInfo(this.plan, message.rate_limit_info, (this.deps.now ?? Date.now)()));
        } else if (message.type === "result") {
          void this.refreshPlan(live.query);
          this.deps.store.setCost(id, live.costBase + message.total_cost_usd);
          if (message.subtype === "error_max_budget_usd") this.setState(id, "failed", "Stopped at the session's spending limit.");
          else if (message.subtype !== "success") this.setState(id, "failed", message.errors?.join("\n") || message.subtype);
          else if (message.is_error) this.setState(id, "failed", turnError ?? message.result);
          else if (this.held.delete(id)) this.setState(id, "needs-you");
          else this.setState(id, live.approvals.size ? "needs-you" : "idle");
          turnError = null;
        } else if (message.type === "assistant" && message.error) {
          turnError =
            message.error === "authentication_failed"
              ? "Claude Code isn't signed in, or its sign-in stopped working. Run claude in a terminal to sign in."
              : message.error === "billing_error"
                ? "Anthropic refused the request for billing reasons. Check the account Claude Code is signed in with."
                : `The request failed (${message.error}).`;
        }
      }
    } catch (err) {
      if (this.live.get(id) === live) this.setState(id, "failed", err instanceof Error ? err.message : String(err));
    } finally {
      // Questions nobody can answer any more (e.g. Claude Code exited) mustn't stay listed. Cleared
      // without `finish`, which would set the session running again over a failure.
      for (const approvalId of live.approvals.keys()) {
        this.pending.delete(approvalId);
        this.emit({ type: "approval-done", approvalId, sessionId: id });
      }
      live.approvals.clear();
      if (this.live.get(id) === live) {
        this.live.delete(id);
        const state = this.deps.store.get(id)?.state;
        if (state === "running" || state === "needs-you") this.setStored(id, "idle");
      }
    }
  }

  private setState(id: string, state: SessionState, error: string | null = null) {
    const live = this.live.get(id);
    if (live && live.record.state === state && !error) return;
    this.setStored(id, state, error);
  }

  private setStored(id: string, state: SessionState, error: string | null = null) {
    this.deps.store.setState(id, state, error);
    this.emitState(id);
  }

  private emitState(id: string) {
    const record = this.deps.store.get(id);
    if (!record) return;
    const live = this.live.get(id);
    if (live) live.record = record;
    this.emit({ type: "state", session: record });
  }

  private emit(event: RuntimeEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

/** Claude Code's /usage data, given up on after 15 seconds. */
async function readPlan(query: Query): Promise<unknown> {
  if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Claude Code didn't answer.")), 15_000);
  });
  try {
    return await Promise.race([query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** One line about a tool call, for approvals and the tool log. */
export function summarizeTool(tool: string, input: Record<string, unknown>): string {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  const text = str("command") ?? str("file_path") ?? str("path") ?? str("url") ?? str("pattern") ?? str("description") ?? str("prompt");
  return text ? `${tool}: ${text.replace(/\s+/g, " ").trim()}` : tool;
}
