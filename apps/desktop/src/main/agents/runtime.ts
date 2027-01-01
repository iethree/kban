import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionMode as SdkPermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { DIRECTOR_PROJECT_ID, type PermissionMode, type ProjectSettings } from "../../ipc/contract";
import { homedir } from "node:os";
import { applyCodexRateLimits, applyRateLimitInfo, codexPlanFromRateLimits, planFromUsageResponse, type PlanUsage } from "../../ipc/usage";
import {
  DEFAULT_PROVIDERS,
  NO_CHOICE,
  normalizeChoice,
  normalizeEffort,
  normalizeModel,
  providerLabel,
  providerOf,
  resolveChoice,
  resolveChoiceFor,
  type EffortLevel,
  type ModelChoice,
  type Provider,
  type Providers,
} from "../../ipc/models";
import { isAskUserQuestion, parseQuestions, questionsSummary, type AgentQuestion, type QuestionAnswers } from "../../ipc/questions";
import { turnOfMessage, type CodexQueryFn } from "./codex";
import { blockPushEnv, checkToolUse, gitProbe, type GitGuard } from "./git-guard";
import { workerEnv } from "./worker-env";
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
  /** When the agent asked. */
  createdAt: number;
  /** Claude Code offered rules that would allow calls like this one for the rest of the session ("Always allow"). */
  canAlwaysAllow: boolean;
  /**
   * Set when the agent asks the user questions (AskUserQuestion): it's answered with `answer`, not
   * allowed, since allowing it without answers tells the agent the user didn't answer. Empty when
   * the questions couldn't be read.
   */
  questions?: AgentQuestion[];
}

/**
 * The rules Claude Code suggested for "always allow", kept to this session: the suggestions can name
 * settings files, and the app doesn't write those behind the user's back. Only rules that allow and
 * extra directories are kept; a suggested permission mode would change the session's mode under the app.
 */
export function sessionPermissions(suggestions: PermissionUpdate[] | undefined): PermissionUpdate[] {
  return (suggestions ?? []).flatMap((u): PermissionUpdate[] => {
    if (u.type === "addRules" && u.behavior === "allow") return [{ ...u, destination: "session" }];
    if (u.type === "addDirectories") return [{ ...u, destination: "session" }];
    return [];
  });
}

export type RuntimeEvent =
  | { type: "message"; sessionId: string; message: SDKMessage }
  | { type: "state"; session: SessionRecord }
  | { type: "approval"; approval: Approval }
  | { type: "approval-done"; approvalId: string; sessionId: string }
  /** The claude.ai plan's 5-hour and weekly limits changed. */
  | { type: "plan"; plan: PlanUsage }
  /** The Codex plan's 5-hour and weekly limits changed; null when Codex is turned off or not installed. */
  | { type: "codexPlan"; plan: PlanUsage | null }
  /**
   * A spending limit stopped the project's work: its daily limit, or its supervisor's own session
   * limit. Running turns are interrupted and wait for the user; the supervisor pauses.
   */
  | { type: "budget"; projectId: string; reason: string };

/** The plan's limits are read again at most this often, and when asked for after this long. */
export const PLAN_REFRESH_MS = 60_000;
export const PLAN_STALE_MS = 5 * 60_000;

/**
 * While a turn runs under a spending limit, what it has spent so far is read from Claude Code at
 * most this often (on its next message), so one long turn can't run far past the limit.
 */
export const SPEND_POLL_MS = 15_000;

/** The most model calls one turn may make, by role; a turn that reaches it stops and waits for the user. */
export const MAX_TURNS: Record<SessionRole, number> = { worker: 300, chat: 300, supervisor: 150, director: 60 };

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

/** Thrown when a spending limit keeps a session from starting a turn. The session waits for the user. */
export class BudgetError extends RuntimeError {}

/** Dollars as the settings show them: $5, $2.50. */
const usd = (n: number) => `$${n % 1 ? n.toFixed(2) : n}`;

/**
 * Messages for a session's streaming input: `send` adds one, and the SDK reads them in order. One
 * goes at a time: the next waits for the current turn's result, so every turn starts only after
 * the spending limits have been checked. `ready` can hold them back (e.g. at a spending limit).
 */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;
  /** A message has gone and its turn hasn't ended. */
  private busy = false;
  private holds = 0;

  constructor(private readonly ready: () => boolean = () => true) {}

  push(text: string) {
    if (this.closed) return;
    this.queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    this.flush();
  }

  /** The turn's result arrived: the next message may go. */
  turnEnded() {
    this.busy = false;
    this.flush();
  }

  /** Holds messages back until `until` settles. */
  hold(until: Promise<unknown>) {
    this.holds++;
    void until.finally(() => {
      this.holds--;
      this.flush();
    });
  }

  /** Lets held messages go if nothing holds them any more. */
  flush() {
    if (!this.waiting || this.busy || this.holds || !this.queue.length || !this.ready()) return;
    const resolve = this.waiting;
    this.waiting = null;
    this.busy = true;
    resolve({ value: this.queue.shift()!, done: false });
  }

  close() {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
          this.flush();
        });
      },
    };
  }
}

interface Live {
  record: SessionRecord;
  query: Query;
  inbox: Inbox;
  /** The latest running total the SDK reported for this query; spend is recorded as it grows. */
  total: number;
  /** The query's own spending cap (`maxBudgetUsd`), and which limit set it. */
  cap: { usd: number; daily: boolean } | null;
  /** Set when a spending limit stopped the session: its turn ends waiting for the user, and queued messages wait. */
  stopped: string | null;
  /** When spend was last read mid-turn, and whether a read is under way. */
  polledAt: number;
  polling: boolean;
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
export const CODEX_MISSING =
  "Codex isn't installed on this Mac. Install it (npm install -g @openai/codex, or brew install codex), run codex in a terminal to sign in, and try again.";
const turnedOff = (provider: Provider) => `${providerLabel(provider)} is turned off. Turn it on in Settings, or pick another model.`;

export class AgentRuntime {
  private live = new Map<string, Live>();
  private pending = new Map<string, Approval>();
  /** Sessions that asked the user something: their turn ends as "needs-you", not "idle". */
  private held = new Set<string>();
  /** What each of those asked and when, until the user answers or the session stops. */
  private questions = new Map<string, { text: string; at: number }>();
  /** The "always allow" rules for each approval waiting, by its id. */
  private alwaysRules = new Map<string, PermissionUpdate[]>();
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private plan: PlanUsage | null = null;
  private planRead: Promise<void> | null = null;
  private planReadAt = 0;
  /** The same for Codex's plan, read on their own so one CLI's limits show without the other. */
  private codexPlan: PlanUsage | null = null;
  private codexPlanRead: Promise<void> | null = null;
  private codexPlanReadAt = 0;

  constructor(
    private readonly deps: {
      query: QueryFn;
      store: SessionStore;
      /**
       * The Claude Code CLI installed on this Mac, or null when it isn't. Agents run it, so they use
       * whatever it's signed in with; the app holds no Anthropic credentials of its own.
       */
      claudeExecutable: () => string | null;
      /** The Codex CLI and a way to run a session on it, for sessions on Codex models. Without it, only Claude Code runs. */
      codex?: {
        executable: () => string | null;
        query: CodexQueryFn;
        /** Reads Codex's `account/rateLimits/read` answer without a session (null: not signed in with a plan). */
        rateLimits?: (executable: string) => Promise<unknown>;
      };
      /** Which agent CLIs are turned on in Settings; all of them without this. */
      providers?: () => Providers;
      clientApp: string;
      /** The app's default model and effort, for sessions and projects that don't pick one. */
      defaults?: () => ModelChoice;
      /**
       * A project's current settings (the Director's under its id), so a limit raised in Settings
       * applies to running sessions too. Without it, or when it gives null, the settings a session
       * started with apply.
       */
      settings?: (projectId: string) => ProjectSettings | null;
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

    const resuming = options.resume ? store.get(options.resume) : null;
    if (options.resume && !resuming) throw new RuntimeError("That session isn't on this Mac.");
    if (options.resume && !options.fork && this.live.has(options.resume)) throw new RuntimeError("That session is already running.");

    // The CLI the session runs: a resumed or forked session keeps its own; a new one its model's.
    const provider = resuming ? resuming.provider : this.providerForNew(options);
    if (!(this.deps.providers?.() ?? DEFAULT_PROVIDERS)[provider]) throw new RuntimeError(turnedOff(provider));
    if (resuming && options.model && providerOf(options.model) !== provider) {
      throw new RuntimeError(`This session runs on ${providerLabel(provider)}, so it can only use ${providerLabel(provider)}'s models.`);
    }
    const executable = provider === "codex" ? (this.deps.codex?.executable() ?? null) : this.deps.claudeExecutable();
    if (!executable) throw new RuntimeError(provider === "codex" ? CODEX_MISSING : CLAUDE_MISSING);

    const daily = this.dailyLimitReached(options.projectId, options.settings);
    if (daily) throw new BudgetError(daily);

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
            provider,
          });
    if (options.resume && !options.fork && (options.model !== undefined || options.effort !== undefined)) {
      store.setChoice(id, normalizeChoice({ ...(options.model !== undefined && { model: options.model }), ...(options.effort !== undefined && { effort: options.effort }) }, record));
    }
    const choice = this.choiceFor(store.get(id)!, options.settings);

    const spent = this.sessionLimitReached(record, options.settings);
    if (spent) throw new BudgetError(spent);
    const cap = this.room(record, options.settings);

    const inbox = new Inbox(() => !this.live.get(id)?.stopped);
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

    const canUseTool: CanUseTool = async (toolName, input, { signal, suggestions }) => {
      // The hook already refuses these; this is a second check before the user is asked.
      const denied = await guardDenies(toolName, input, options.cwd);
      if (denied) return { behavior: "deny", message: denied };
      return new Promise<PermissionResult>((resolve) => {
        const asks = isAskUserQuestion(toolName);
        const questions = asks ? parseQuestions(input) : undefined;
        // Questions are answered, so no rule could allow the next one.
        const always = asks ? [] : sessionPermissions(suggestions);
        const approval: Approval = {
          id: crypto.randomUUID(),
          sessionId: id,
          toolName,
          input,
          summary: questions?.length ? questionsSummary(questions) : summarizeTool(toolName, input),
          createdAt: (this.deps.now ?? Date.now)(),
          canAlwaysAllow: always.length > 0,
          ...(questions && { questions }),
        };
        const finish = (result: PermissionResult) => {
          if (!approvals.delete(approval.id)) return;
          this.pending.delete(approval.id);
          this.alwaysRules.delete(approval.id);
          this.emit({ type: "approval-done", approvalId: approval.id, sessionId: id });
          if (!approvals.size) this.setState(id, "running");
          resolve(result);
        };
        approvals.set(approval.id, finish);
        this.pending.set(approval.id, approval);
        if (always.length) this.alwaysRules.set(approval.id, always);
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
      maxTurns: MAX_TURNS[record.role] ?? MAX_TURNS.worker,
      ...options.extra,
      cwd: options.cwd,
      ...sdkPermissionMode(options.settings.permissionMode),
      canUseTool,
      includePartialMessages: true,
      // A subagent's text and thinking too, so the chat can show what it did, not only its tool calls.
      forwardSubagentText: true,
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
        // A worker runs a card's text as its prompt, so it gets no secrets it doesn't need.
        ...(store.get(id)!.role === "worker" ? workerEnv(process.env) : process.env),
        ...(guard && !guard.allowPush ? blockPushEnv(process.env) : {}),
        // Shell commands can inherit markers from the app's parent. Keep explicit kban overrides.
        ...(!process.env.KBAN_AGENT && !process.env.KANBAN_AGENT ? { KBAN_AGENT: provider } : {}),
        CLAUDE_AGENT_SDK_CLIENT_APP: this.deps.clientApp,
      },
      ...(cap ? { maxBudgetUsd: cap.usd } : {}),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      pathToClaudeCodeExecutable: executable,
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.resume && options.resumeAt ? { resumeSessionAt: options.resumeAt } : {}),
      ...(options.fork ? { forkSession: true, sessionId: id } : options.resume ? {} : { sessionId: id }),
    };

    const query =
      provider === "codex"
        ? this.deps.codex!.query({
            prompt: inbox,
            options: sdkOptions,
            sessionId: id,
            executable,
            clientApp: this.deps.clientApp,
            thread: {
              // A session that failed before Codex started its thread starts a new one.
              resume: resuming?.externalId ?? null,
              fork: !!options.fork,
              forkAtTurn: options.fork ? turnOfMessage(options.resumeAt) : null,
              onThread: (threadId) => store.setExternalId(id, threadId),
            },
            onRateLimits: (update) => this.setCodexPlan(applyCodexRateLimits(this.codexPlan, update, now())),
          })
        : this.deps.query({ prompt: inbox, options: sdkOptions });
    const live: Live = { record, query, inbox, total: 0, cap, stopped: null, polledAt: now(), polling: false, approvals, settings: options.settings };
    this.live.set(id, live);
    if (options.resume) {
      // A resumed or forked query's running total starts from what its transcript saved, which was
      // counted already: it's read before the first message, and only spending beyond it is recorded.
      inbox.hold(
        readSessionCost(query, 5_000).then((total) => {
          if (total !== null && this.live.get(id) === live) live.total = Math.max(live.total, total);
        }),
      );
    }
    if (options.prompt) this.send(id, options.prompt);
    else this.emitState(id);
    void this.pump(live);
    return this.live.get(id)?.record ?? store.get(id)!;
  }

  /**
   * Sends the user's (or supervisor's, or Director's) message; the session works on it after its
   * current turn. Throws a BudgetError, and leaves the session waiting for the user, when a spending
   * limit is reached.
   */
  send(sessionId: string, text: string) {
    const live = this.live.get(sessionId);
    if (!live) throw new RuntimeError("That session isn't running. Resume it first.");
    const over = this.overBudget(live);
    if (over) {
      if (over.daily) this.dailyLimitHit(live.record.projectId, over.reason);
      else this.halt(live, over.reason);
      throw new BudgetError(over.reason);
    }
    live.stopped = null;
    live.inbox.push(text);
    this.held.delete(sessionId);
    this.questions.delete(sessionId);
    this.setState(sessionId, "running");
  }

  /**
   * Changes Claude Code settings (its flag layer) in a running session, e.g. when it compacts. A
   * null value drops the key again. Does nothing if the session isn't running or Claude Code can't.
   */
  async applySettings(sessionId: string, settings: Parameters<Query["applyFlagSettings"]>[0]) {
    const live = this.live.get(sessionId);
    if (!live || typeof live.query.applyFlagSettings !== "function") return;
    await live.query.applyFlagSettings(settings);
  }

  /** Stops the current turn. The session stays open for the next message. */
  async interrupt(sessionId: string) {
    const live = this.live.get(sessionId);
    if (!live) return;
    for (const finish of [...live.approvals.values()]) finish({ behavior: "deny", message: "Interrupted by the user.", interrupt: true });
    await live.query.interrupt();
  }

  /**
   * Answers an approval. `message` tells the agent why, when denying. `always` allows calls like it
   * for the rest of the session too, when Claude Code offered a rule for that.
   */
  respond(approvalId: string, allow: boolean, message?: string, always = false) {
    for (const live of this.live.values()) {
      const finish = live.approvals.get(approvalId);
      if (!finish) continue;
      const approval = this.pending.get(approvalId);
      // Questions are answered with `answer`: allowed without answers, the agent hears nobody answered.
      if (allow && approval?.questions) return false;
      const rules = always ? this.alwaysRules.get(approvalId) : undefined;
      finish(
        allow
          ? { behavior: "allow", updatedInput: approval?.input ?? {}, ...(rules && { updatedPermissions: rules }) }
          : { behavior: "deny", message: message || "The user said no." },
      );
      return true;
    }
    return false;
  }

  /**
   * Answers an agent's questions (an approval with `questions`): the tool runs with the answers,
   * keyed by question text. Returns false if there's no such question waiting.
   */
  answer(approvalId: string, answers: QuestionAnswers) {
    const approval = this.pending.get(approvalId);
    if (!approval?.questions) return false;
    for (const live of this.live.values()) {
      const finish = live.approvals.get(approvalId);
      if (!finish) continue;
      finish({
        behavior: "allow",
        updatedInput: { ...approval.input, answers: answers.answers, ...(answers.annotations && { annotations: answers.annotations }) },
      });
      return true;
    }
    return false;
  }

  async setPermissionMode(sessionId: string, mode: PermissionMode) {
    await this.live.get(sessionId)?.query.setPermissionMode(sdkPermissionMode(mode).permissionMode);
  }

  /** The session asked the user `question`: when its turn ends, it waits as "needs-you". */
  holdForUser(sessionId: string, question?: string) {
    this.held.add(sessionId);
    if (question) this.questions.set(sessionId, { text: question, at: (this.deps.now ?? Date.now)() });
  }

  /** The question the session asked the user and is waiting on, if any. */
  question(sessionId: string): string | null {
    return this.questions.get(sessionId)?.text ?? null;
  }

  /** When the session asked the question it's waiting on, if any. */
  questionAskedAt(sessionId: string): number | null {
    return this.questions.get(sessionId)?.at ?? null;
  }

  /**
   * What the session runs with: its own choice, else its project's, else the app's. Only models of
   * the session's CLI count: a Codex session ignores a Claude model picked for its project.
   */
  choiceFor(session: SessionRecord, settings: ProjectSettings): ModelChoice {
    return resolveChoiceFor(session.provider, session, settings, this.deps.defaults?.() ?? NO_CHOICE);
  }

  /** Bind board tools to the same provider as the session, including a resume or fork. */
  providerFor(options: Pick<StartOptions, "model" | "settings" | "resume">): Provider {
    return (options.resume && this.deps.store.get(options.resume)?.provider) || this.providerForNew(options);
  }

  /**
   * The CLI a new session runs: the one its own model needs, else its project's or the app's
   * default model's if that CLI is on, else whichever is on (Claude Code first).
   */
  private providerForNew(options: Pick<StartOptions, "model" | "settings">): Provider {
    const enabled = this.deps.providers?.() ?? DEFAULT_PROVIDERS;
    const own = options.model ? providerOf(normalizeModel(options.model)) : null;
    if (own) return own;
    const inherited = providerOf(resolveChoice(options.settings, this.deps.defaults?.() ?? NO_CHOICE).model);
    if (inherited && enabled[inherited]) return inherited;
    return enabled.claude || !enabled.codex ? "claude" : "codex";
  }

  /**
   * Sets the session's own model or effort (null goes back to the project's default). A running
   * session switches from its next turn.
   */
  async setModel(sessionId: string, patch: Partial<ModelChoice>): Promise<SessionRecord | null> {
    const { store } = this.deps;
    const before = store.get(sessionId);
    if (!before) return null;
    // A session keeps its CLI: another CLI's model is ignored.
    if (patch.model && providerOf(patch.model) !== before.provider) {
      const { model: _, ...rest } = patch;
      patch = rest;
    }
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
    const query = through ?? [...this.live.values()].find((l) => l.record.provider === "claude")?.query;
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

  /**
   * The Codex plan's 5-hour and weekly limits, as last read; null until they have been, and while
   * Codex is turned off or not installed. Read again like Claude's (`planUsage`), on their own.
   */
  codexPlanUsage(): PlanUsage | null {
    if (!this.codexReady()) {
      this.setCodexPlan(null);
      return null;
    }
    const now = (this.deps.now ?? Date.now)();
    if (!this.codexPlan || now - this.codexPlan.updatedAt > PLAN_STALE_MS) void this.refreshCodexPlan();
    return this.codexPlan;
  }

  /** Asks a short-lived Codex app server for the plan's limits, at most once per PLAN_REFRESH_MS. */
  refreshCodexPlan(): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const read = this.deps.codex?.rateLimits;
    const executable = this.codexReady() ? this.deps.codex!.executable() : null;
    if (!read || !executable) return Promise.resolve();
    if (this.codexPlanRead) return this.codexPlanRead;
    if (now() - this.codexPlanReadAt < PLAN_REFRESH_MS) return Promise.resolve();
    this.codexPlanReadAt = now();
    this.codexPlanRead = (async () => {
      try {
        const raw = await read(executable);
        // Not signed in with a plan: nothing to show.
        const plan = raw === null ? { available: false, fiveHour: null, weekly: null, updatedAt: now() } : codexPlanFromRateLimits(raw, now());
        if (plan) this.setCodexPlan(plan);
      } catch (err) {
        // An older Codex, or it couldn't reach ChatGPT: keep what was known.
        console.warn("Couldn't read Codex's usage limits", err);
      } finally {
        this.codexPlanRead = null;
      }
    })();
    return this.codexPlanRead;
  }

  private codexReady() {
    return !!(this.deps.providers?.() ?? DEFAULT_PROVIDERS).codex && !!this.deps.codex?.executable();
  }

  private setCodexPlan(plan: PlanUsage | null) {
    if (plan === this.codexPlan) return;
    this.codexPlan = plan;
    this.emit({ type: "codexPlan", plan });
  }

  /** Ends the session's process. It can be resumed later from its transcript. */
  stop(sessionId: string) {
    const live = this.live.get(sessionId);
    if (!live) return;
    for (const finish of [...live.approvals.values()]) finish({ behavior: "deny", message: "The session was closed.", interrupt: true });
    live.inbox.close();
    live.query.close();
    this.sessionEnded(live);
  }

  private sessionEnded(live: Live) {
    const { id, role } = live.record;
    if (this.live.get(id) !== live) return;
    this.live.delete(id);
    const state = this.deps.store.get(id)?.state;
    if (state === "running" || state === "needs-you") this.setStored(id, "idle");
    // Between turns a supervisor is already idle, but it can no longer receive board updates.
    else if (role === "supervisor" && state === "idle") this.emitState(id);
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
        // At a spending limit it waits for the user, who can raise the limit and carry on.
        this.deps.store.setState(s.id, err instanceof BudgetError ? "needs-you" : "failed", err instanceof Error ? err.message : String(err));
      }
    }
    return resumed;
  }

  /** What the project's sessions have spent today. */
  spentToday(projectId: string): number {
    return this.deps.store.spentSince(projectId, startOfDay((this.deps.now ?? Date.now)()));
  }

  /** The project's settings now, else those the session started with. */
  private settingsOf(live: Live): ProjectSettings {
    return this.deps.settings?.(live.record.projectId) ?? live.settings;
  }

  /** Why the project may not start another turn today, or null. */
  private dailyLimitReached(projectId: string, settings: ProjectSettings): string | null {
    const limit = settings.dailyBudgetUsd;
    if (limit === null || this.spentToday(projectId) < limit) return null;
    return projectId === DIRECTOR_PROJECT_ID
      ? `The Director has spent its ${usd(limit)} for today. Raise its daily limit in Settings to keep going.`
      : `This project has spent its ${usd(limit)} for today. Raise the limit in Settings to keep going.`;
  }

  /** Why the session may not start another turn, or null. */
  private sessionLimitReached(record: SessionRecord, settings: ProjectSettings): string | null {
    const limit = settings.sessionBudgetUsd;
    if (limit === null || record.costUsd < limit) return null;
    return `This session has spent its ${usd(limit)} limit. Fork it or raise the limit in Settings.`;
  }

  /** The spending limit a live session has reached, if any; `daily` when it's the project's. */
  private overBudget(live: Live): { reason: string; daily: boolean } | null {
    const settings = this.settingsOf(live);
    const record = this.deps.store.get(live.record.id) ?? live.record;
    const daily = this.dailyLimitReached(record.projectId, settings);
    if (daily) return { reason: daily, daily: true };
    const session = this.sessionLimitReached(record, settings);
    return session ? { reason: session, daily: false } : null;
  }

  /** What a new query on the session may spend before Claude Code stops it: the lower of what's left under each limit. */
  private room(record: SessionRecord, settings: ProjectSettings): { usd: number; daily: boolean } | null {
    const session = settings.sessionBudgetUsd === null ? null : settings.sessionBudgetUsd - record.costUsd;
    const daily = settings.dailyBudgetUsd === null ? null : settings.dailyBudgetUsd - this.spentToday(record.projectId);
    if (daily !== null && (session === null || daily < session)) return { usd: Math.max(daily, 0.01), daily: true };
    return session === null ? null : { usd: Math.max(session, 0.01), daily: false };
  }

  /** Why Claude Code stopped the query at its cap. */
  private capReason(live: Live): string {
    const settings = this.settingsOf(live);
    if (live.cap?.daily && settings.dailyBudgetUsd !== null) {
      return live.record.projectId === DIRECTOR_PROJECT_ID
        ? `The Director reached its ${usd(settings.dailyBudgetUsd)} daily limit. Raise it in Settings, then send a message to carry on.`
        : `This project reached its ${usd(settings.dailyBudgetUsd)} daily limit. Raise it in Settings, then send a message to carry on.`;
    }
    return settings.sessionBudgetUsd !== null
      ? `Stopped at this session's ${usd(settings.sessionBudgetUsd)} limit. Fork it or raise the limit in Settings.`
      : "Stopped at its spending limit.";
  }

  /**
   * Records what the query has spent since it was last counted. `total` is the SDK's running total
   * for the query; a result's total below the last one means Claude Code started counting again
   * (after /clear), and a read mid-turn that's behind a result is stale.
   */
  private countSpend(live: Live, total: number, fromResult: boolean) {
    if (!Number.isFinite(total) || total < 0) return;
    let spent = total - live.total;
    if (spent < 0) {
      if (!fromResult) return;
      spent = total;
    }
    live.total = total;
    if (spent <= 0) return;
    this.deps.store.addSpend(live.record.id, spent);
    if (!fromResult) this.emitState(live.record.id);
  }

  /**
   * Mid-turn, under a spending limit: reads what the turn has spent so far (at most every
   * SPEND_POLL_MS), and stops it if a limit is reached, rather than waiting for its result.
   */
  private pollSpend(live: Live) {
    const now = (this.deps.now ?? Date.now)();
    if (live.polling || live.stopped || now - live.polledAt < SPEND_POLL_MS) return;
    const settings = this.settingsOf(live);
    if (settings.dailyBudgetUsd === null && settings.sessionBudgetUsd === null) return;
    live.polling = true;
    live.polledAt = now;
    void readSessionCost(live.query, 15_000)
      .then((total) => {
        if (total === null || this.live.get(live.record.id) !== live) return;
        this.countSpend(live, total, false);
        const over = live.stopped ? null : this.overBudget(live);
        if (!over) return;
        if (over.daily) this.dailyLimitHit(live.record.projectId, over.reason);
        else this.limitHit(live, false, over.reason, true);
      })
      .catch(() => {})
      .finally(() => {
        live.polling = false;
      });
  }

  /** A limit stopped this session: the project's daily limit stops the rest of its work too, and the supervisor pauses. */
  private limitHit(live: Live, daily: boolean, reason: string, haltThis = false) {
    if (daily) return this.dailyLimitHit(live.record.projectId, reason);
    if (haltThis) this.halt(live, reason);
    if (live.record.role === "supervisor") this.emit({ type: "budget", projectId: live.record.projectId, reason });
  }

  /** The project's daily limit is reached: every turn it has running stops and waits for the user, and listeners hear. */
  private dailyLimitHit(projectId: string, reason: string) {
    for (const live of [...this.live.values()]) {
      if (live.record.projectId === projectId && !live.stopped) this.halt(live, reason);
    }
    this.emit({ type: "budget", projectId, reason });
  }

  /**
   * Stops the session at a spending limit. A turn under way is interrupted and ends waiting for the
   * user (see `pump`); an idle session stays idle. Messages queued for it wait until one gets
   * through the limits again.
   */
  private halt(live: Live, reason: string) {
    live.stopped = reason;
    if (live.record.state === "running" || live.approvals.size > 0) void this.interrupt(live.record.id).catch(() => {});
  }

  /** Closes the session's query, leaving its stored state as it is. */
  private end(live: Live) {
    for (const finish of [...live.approvals.values()]) finish({ behavior: "deny", message: "The session was closed.", interrupt: true });
    if (this.live.get(live.record.id) === live) this.live.delete(live.record.id);
    live.inbox.close();
    live.query.close();
  }

  private async pump(live: Live) {
    const id = live.record.id;
    // An API error arrives on the assistant message; the turn's result then says only that it failed.
    let turnError: string | null = null;
    try {
      for await (const message of live.query) {
        // Count a late result from a stopped query without reporting it to a restarted supervisor.
        if (this.live.get(id) !== live) {
          if (message.type === "result") this.countSpend(live, message.total_cost_usd, true);
          break;
        }
        this.emit({ type: "message", sessionId: id, message });
        if (message.type === "rate_limit_event") {
          this.setPlan(applyRateLimitInfo(this.plan, message.rate_limit_info, (this.deps.now ?? Date.now)()));
        } else if (message.type === "result") {
          if (live.record.provider === "claude") void this.refreshPlan(live.query);
          this.countSpend(live, message.total_cost_usd, true);
          // Checked before the next turn starts, so a limit reached in this one stops the session here.
          const already = live.stopped;
          const over = already ? null : this.overBudget(live);
          if (over) live.stopped = over.reason;
          if (message.subtype === "error_max_budget_usd") {
            // Claude Code stopped at the query's own cap. The cap can't be raised in a running query,
            // so it ends; the next message resumes it with what's left under the limits then.
            const reason = live.stopped ?? this.capReason(live);
            this.held.delete(id);
            this.end(live);
            this.setStored(id, "needs-you", reason);
            if (!already) this.limitHit(live, over?.daily ?? live.cap?.daily ?? false, reason);
          } else if (live.stopped) {
            this.held.delete(id);
            this.setState(id, "needs-you", live.stopped);
            if (over) this.limitHit(live, over.daily, over.reason);
          } else if (message.subtype === "error_max_turns") {
            this.setState(id, "needs-you", `Stopped after ${message.num_turns} steps without finishing. Send a message to let it carry on.`);
          } else if (message.subtype !== "success") this.setState(id, "failed", message.errors?.join("\n") || message.subtype);
          else if (message.is_error) this.setState(id, "failed", turnError ?? message.result);
          else if (this.held.delete(id)) this.setState(id, "needs-you");
          else this.setState(id, live.approvals.size ? "needs-you" : "idle");
          turnError = null;
          live.inbox.turnEnded();
        } else if (message.type === "assistant") {
          if (message.error) {
            turnError =
              message.error === "authentication_failed"
                ? "Claude Code isn't signed in, or its sign-in stopped working. Run claude in a terminal to sign in."
                : message.error === "billing_error"
                  ? "Anthropic refused the request for billing reasons. Check the account Claude Code is signed in with."
                  : `The request failed (${message.error}).`;
          }
          this.pollSpend(live);
        }
      }
    } catch (err) {
      if (this.live.get(id) === live) this.setState(id, "failed", err instanceof Error ? err.message : String(err));
    } finally {
      // Questions nobody can answer any more (e.g. Claude Code exited) mustn't stay listed. Cleared
      // without `finish`, which would set the session running again over a failure.
      for (const approvalId of live.approvals.keys()) {
        this.pending.delete(approvalId);
        this.alwaysRules.delete(approvalId);
        this.emit({ type: "approval-done", approvalId, sessionId: id });
      }
      live.approvals.clear();
      this.sessionEnded(live);
    }
  }

  private setState(id: string, state: SessionState, error: string | null = null) {
    const live = this.live.get(id);
    if (live && live.record.state === state && !error) return;
    this.setStored(id, state, error);
  }

  private setStored(id: string, state: SessionState, error: string | null = null) {
    // A question stays open while the session runs on (e.g. through an approval) or waits for the answer.
    if (state === "idle" || state === "failed") this.questions.delete(id);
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
async function readPlan(query: Query, timeoutMs = 15_000): Promise<unknown> {
  if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Claude Code didn't answer.")), timeoutMs);
  });
  try {
    return await Promise.race([query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The query's running total so far, from Claude Code's /usage data; null when it can't say. */
async function readSessionCost(query: Query, timeoutMs: number): Promise<number | null> {
  try {
    const raw = (await readPlan(query, timeoutMs)) as { session?: { total_cost_usd?: unknown } } | null;
    const total = raw?.session?.total_cost_usd;
    return typeof total === "number" && Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

/** One line about a tool call, for approvals and the tool log. */
export function summarizeTool(tool: string, input: Record<string, unknown>): string {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  const text = str("command") ?? str("file_path") ?? str("path") ?? str("url") ?? str("pattern") ?? str("description") ?? str("prompt");
  return text ? `${tool}: ${text.replace(/\s+/g, " ").trim()}` : tool;
}
