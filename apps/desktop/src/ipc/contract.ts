import type { ConnectionState } from "@kban/client/connection";
import type { ActivityEntry } from "@kban/shared/activity";
import type { Op } from "@kban/shared/types";
import type { Approval, RuntimeEvent } from "../main/agents/runtime";
import type { QuestionAnswers } from "./questions";
import type { SessionRecord } from "../main/agents/store";
import type { SupervisorState } from "../main/agents/supervisor";
import type { OverviewColumn, ProjectOverview } from "../main/overview";
import type { EffortLevel, ModelChoice, ModelOption, Providers } from "./models";
import type { PlanUsage } from "./usage";
import type { Subagent } from "./subagents";
import type { AgentState, AgentStatus, NeedsYou, StatusNotice } from "./status";
import { TERMINAL_CHANNELS, TERMINAL_EVENTS, type TerminalApi, type TerminalEvents } from "./terminal";
import { FILES_CHANNELS, type FilesApi } from "./files";
import { GITHUB_CHANNELS, type GithubApi } from "./github";
import { WORKTREES_CHANNELS, type WorktreesApi } from "./worktrees";

export type { AgentState, AgentStatus, ConnectionState, EffortLevel, ModelChoice, NeedsYou, PlanUsage, StatusNotice };

/**
 * The typed boundary between the renderer and the main process. The renderer can only call the
 * channels listed here, through the preload bridge; it never gets Node or Electron APIs itself.
 */

/** Calls the renderer can make, as `channel: (args) => result`. Results arrive as promises. */
export interface MainApi extends TerminalApi, FilesApi, GithubApi, WorktreesApi {
  "app:info": () => { version: string; platform: string };
  /** The newer release the last update check found, or null. Changes follow as `app:update`. */
  "app:update": () => AvailableUpdate | null;
  /** Checks for updates now and offers to install one; the answer is a dialog. */
  "app:checkForUpdates": () => void;
  /** What the main window had open when the app last ran, to open it again. */
  "app:workspace": () => Workspace;
  /** Remembers the fields in `patch` for the next launch, and returns the result. */
  "app:setWorkspace": (patch: Partial<Workspace>) => Workspace;
  "projects:list": () => DesktopProject[];
  /** The folders the user picked (several at once is fine); empty when they cancel. */
  "projects:chooseFolder": () => FolderInfo[];
  "projects:add": (request: AddProjectRequest) => AddProjectResult;
  "projects:remove": (id: string) => void;
  /** Connects to the project's board, if it isn't connected, and returns its state. Updates follow as `board:state`. */
  "board:open": (projectId: string) => ConnectionState;
  "board:close": (projectId: string) => void;
  "board:dispatch": (projectId: string, op: Op) => void;
  "board:retry": (projectId: string) => void;
  /** Saves a key for a protected board (in the Keychain) and reconnects with it. */
  "board:setKey": (projectId: string, key: string) => void;
  /** GETs `/api/p/<id><path>` with the project's key. */
  "board:get": (projectId: string, path: string) => { status: number; body: string };
  /** POSTs an image or video to `/api/p/<id>/media` with the project's key. */
  "board:upload": (projectId: string, file: { name: string; type: string; data: Uint8Array<ArrayBuffer> }) => { status: number; body: string };
  /** Reconnects closed boards now, e.g. when the window regains focus. */
  "board:wake": () => void;
  "settings:open": () => void;
  /** `director`: the Director's settings, set with "settings:setProject" under DIRECTOR_PROJECT_ID. */
  "settings:get": () => { app: AppSettingsView; projects: { project: DesktopProject; settings: ProjectSettings }[]; director: ProjectSettings };
  "settings:setProject": (projectId: string, patch: Partial<ProjectSettings>) => ProjectSettings;
  /** Looks for the Claude Code and Codex CLIs again, e.g. after the user installs one, and reads Codex's models again. */
  "settings:checkClaude": () => AppSettingsView;
  /** Turns agent CLIs on or off. */
  "settings:setProviders": (patch: Partial<Providers>) => Providers;
  /** The model and effort agents use unless their project or session picks one. */
  "settings:setDefaults": (patch: Partial<ModelChoice>) => ModelChoice;
  /** Colours the dock icon (#rrggbb), or puts back the app's ink with null. Returns what's stored. */
  "settings:setIconColor": (color: string | null) => string | null;
  /** Sets the name the user signs comments with, in every project. Returns what's stored. */
  "settings:setUserName": (name: string) => string;
  /** Turns macOS notifications for each trigger on or off. Returns what's stored. */
  "settings:setNotifications": (patch: Partial<NotificationSettings>) => NotificationSettings;
  "agents:list": (filter: { projectId?: string; cardId?: string }) => SessionRecord[];
  /** Sessions' statuses (running, needs you, failed, idle; unseen), newest first. Changes follow as `agent:status`. */
  "agents:statuses": (filter: { projectId?: string }) => AgentStatus[];
  /** The user opened the session, so it's no longer unseen. Returns its status. */
  "agents:seen": (sessionId: string) => AgentStatus | null;
  /** Starts an agent in the project's repository, or resumes or forks one of its sessions. */
  "agents:start": (request: StartAgentRequest) => { ok: true; session: SessionRecord } | { ok: false; error: string };
  "agents:send": (sessionId: string, text: string) => { ok: true } | { ok: false; error: string };
  "agents:interrupt": (sessionId: string) => void;
  "agents:stop": (sessionId: string) => void;
  "agents:approvals": () => Approval[];
  /**
   * Allows or denies a tool call an agent asked about. `always` also allows calls like it for the
   * rest of the session, when the approval offers that (`canAlwaysAllow`).
   */
  "agents:respond": (approvalId: string, allow: boolean, message?: string, always?: boolean) => boolean;
  /** Answers an agent's questions (an approval with `questions`), keyed by question text. */
  "agents:answer": (approvalId: string, answers: QuestionAnswers) => boolean;
  "agents:toolCalls": (sessionId: string) => { tool: string; summary: string; ok: boolean; at: number }[];
  /** The session's saved transcript, oldest first: SDK user and assistant messages. */
  "agents:history": (sessionId: string) => unknown[];
  /** The subagents each of these sessions spawned (top level only), from their saved transcripts. Sessions with none are left out. */
  "agents:subagents": (sessionIds: string[]) => Record<string, Subagent[]>;
  /** Claims the card and starts a worker on it. `force` takes over a card someone else claimed. */
  "agents:startCard": (projectId: string, cardId: string, force?: boolean) => { ok: true; session: SessionRecord } | { ok: false; error: string; claimedBy?: string };
  /** Picks the session's own model or effort (null: the project's default) and applies it to a running session. */
  "agents:setModel": (sessionId: string, patch: Partial<ModelChoice>) => SessionRecord | null;
  /** Every project with what its agents are doing, for the all-projects board. Connects every board. */
  "overview:get": () => ProjectOverview[];
  /** The claude.ai plan's 5-hour and weekly limits, as last read (null: not yet). Fresh ones follow as a "plan" agent event. */
  "agents:planUsage": () => PlanUsage | null;
  /**
   * The Codex plan's 5-hour and weekly limits, as last read (null: not yet, or Codex is off or not
   * installed). Fresh ones follow as a "codexPlan" agent event.
   */
  "agents:codexPlanUsage": () => PlanUsage | null;
  /** What the project's agents spent today, and the daily limit, for the title bar. */
  "agents:spend": (projectId: string) => { today: number; dailyBudget: number | null; label: string };
  /** The project's supervisor: stopped, running or paused. Changes follow as `supervisor:state`. */
  "supervisor:state": (projectId: string) => SupervisorState;
  /** Send a saved user prompt to this project’s supervisor, starting it if needed. */
  "supervisor:command": (projectId: string, prompt: string) => { ok: true; state: SupervisorState } | { ok: false; error: string };
  /** Starts the supervisor, or lets a paused one carry on. */
  "supervisor:play": (projectId: string) => { ok: true; state: SupervisorState } | { ok: false; error: string };
  /** Stops new work starting; running workers carry on. */
  "supervisor:pause": (projectId: string) => SupervisorState;
  /** Ends the supervisor and every worker on the project. */
  "supervisor:stop": (projectId: string) => SupervisorState;
  /**
   * Opens a file or folder with its default app: an absolute path, or one relative to the repository.
   * Only paths in the project, its worktrees or the OS's temporary folders are opened (see main/files.ts).
   */
  "app:openPath": (projectId: string, path: string) => { ok: true } | { ok: false; error: string };
  /** Opens the repository, or a file or folder (as for "app:openPath"), in VS Code. */
  "app:openInVSCode": (projectId: string, path?: string) => { ok: true } | { ok: false; error: string };
  /**
   * Shows a native context menu at the pointer, or at `at` (client pixels in the page, e.g. a row
   * whose menu was opened from the keyboard); returns the id of the item picked, or null.
   */
  "app:contextMenu": (items: ContextMenuItem[], at?: { x: number; y: number }) => string | null;
  /** Asks the user to confirm, in a sheet on the window; true if they did. */
  "app:confirm": (request: ConfirmRequest) => boolean;
  /** What the window shows, so the menu bar can check and enable its items. Fields left out stay as they were. */
  "app:setMenuState": (patch: Partial<MenuState>) => void;
  /** Closes the window that asked. */
  "app:closeWindow": () => void;
}

/** An item in a context menu. Items with an `id` send it back when picked. */
export type ContextMenuItem =
  | { type: "separator" }
  | { id?: string; label: string; enabled?: boolean; checked?: boolean; submenu?: ContextMenuItem[] };

export interface ConfirmRequest {
  message: string;
  detail?: string;
  /** The confirming button's label, e.g. "Delete". */
  confirm: string;
  /** Return doesn't confirm a destructive action; the user picks the button. */
  destructive?: boolean;
}

/** A project's sections, as the View menu lists them. */
export type ProjectSection = "board" | "list" | "docs" | "activity" | "stats";

/** What the main window shows, for the menu bar. */
export interface MenuState {
  /** A project is on screen (not the all-projects board). */
  project: boolean;
  /** How many projects the app has. */
  projects: number;
  /** The project's section on screen; null without a project. */
  section: ProjectSection | null;
  /** The project's panes; null without a project. */
  panes: WorkspacePanes | null;
  sidebarCollapsed: boolean;
  /** A pane was closed and can be opened again. */
  canReopenPane: boolean;
}

export type { Approval, OverviewColumn, ProjectOverview, RuntimeEvent, SessionRecord, SupervisorState };

export interface StartAgentRequest {
  projectId: string;
  cardId?: string;
  prompt?: string;
  title?: string;
  resume?: string;
  fork?: boolean;
  /** With `fork`: the message to fork from. */
  resumeAt?: string;
  /** The session's own model and effort; a fork keeps its original's unless these are given. */
  model?: string | null;
  effort?: EffortLevel | null;
}

/**
 * How much an agent may do without asking. "auto" is Claude Code's auto mode; "ask" asks before
 * every tool call; "acceptEdits" asks only before shell commands; "fullAuto" never asks.
 */
export type PermissionMode = "auto" | "ask" | "acceptEdits" | "fullAuto";

export interface ProjectSettings {
  permissionMode: PermissionMode;
  /** Cards the supervisor works on at once. */
  maxWorkers: number;
  /** Spending limit for one agent session, in US dollars; null for none. */
  sessionBudgetUsd: number | null;
  /** Spending limit for the project per day, in US dollars; null for none. */
  dailyBudgetUsd: number | null;
  /** Push the branch after a card's commit lands. */
  pushAfterLanding: boolean;
  /** Run in a worker's worktree before its commit lands, e.g. "bun test"; empty to skip. */
  testCommand: string;
  /** The project's agents' model and reasoning effort; null for the app's default. */
  model: string | null;
  effort: EffortLevel | null;
  /**
   * The supervisor's conversation is compacted (summarised) when its context reaches this many
   * tokens; null leaves it to Claude Code.
   */
  supervisorCompactTokens: number | null;
}

/** Which events show a macOS notification while kban isn't the focused app. */
export interface NotificationSettings {
  /** An agent asked a question, wants approval for a tool call, or stopped to wait for the user. */
  question: boolean;
  /** A card moved into the in-progress column. */
  cardStarted: boolean;
  /** A card moved into the done column. */
  cardFinished: boolean;
  /** The last open card (from to-do up to done) moved into the done column. */
  allFinished: boolean;
}

/** The panes a project shows side by side. */
export interface WorkspacePanes {
  board: boolean;
  chat: boolean;
  terminal: boolean;
  /** Browse and read the repository's files. */
  code: boolean;
  /** The open pull requests for the repository's branches. */
  github: boolean;
  commands: boolean;
}

/** What the main window has open, kept in the main process so the next launch opens it again. */
export interface Workspace {
  /** The project shown last; null for none. It may since have been removed. */
  projectId: string | null;
  /** The all-projects board was showing. */
  overview: boolean;
  /** The panes shown; null until the app first saves them. */
  panes: WorkspacePanes | null;
}

export interface AppSettingsView {
  /** The Claude Code CLI agents run, and so sign in with; null when it isn't installed. */
  claude: { path: string; version: string } | null;
  /** The Codex CLI, for agents on Codex models; null when it isn't installed. */
  codex: { path: string; version: string } | null;
  /** Which agent CLIs are turned on. Models of a CLI that's off (or not installed) aren't offered. */
  providers: Providers;
  /** The models Claude Code offers, by full id; the built-in list until read, or when reading it fails. */
  claudeModels: ModelOption[];
  /** The models the Codex CLI offers (ids "codex:<model>"); empty until read, or when it isn't installed. */
  codexModels: ModelOption[];
  /** The model and effort agents use unless their project or session picks one; null leaves it to Claude Code. */
  defaults: ModelChoice;
  /** The dock icon's colour as #rrggbb; null for the app's own ink. */
  iconColor: string | null;
  /** The name the user signs comments with on every board; "" until they set one. A display name only: nothing checks it. */
  userName: string;
  /** Which events show a macOS notification. */
  notifications: NotificationSettings;
}

/** Director sessions aren't in a project; they're stored, listed and started under this id. */
export const DIRECTOR_PROJECT_ID = "director";

/** A repository the app works on, and its board. Keys never cross to the renderer in this shape. */
export interface DesktopProject {
  id: string;
  origin: string;
  title: string;
  repoPath: string;
  hasKey: boolean;
  /** The board's page on the web. */
  url: string;
}

/** A folder the user picked, before it is added. */
export interface FolderInfo {
  path: string;
  name: string;
  isGitRepo: boolean;
  /** The folder's .kban file, if it has one. */
  link: { project: string; hasKey: boolean } | null;
  alreadyAdded: boolean;
}

/**
 * Adds `path`. With `newTitle` the app creates a board; with `projectUrl` it links the board the
 * user pasted; with neither it uses the folder's .kban file.
 */
export interface AddProjectRequest {
  path: string;
  projectUrl?: string;
  key?: string;
  newTitle?: string;
}

export type AddProjectResult =
  | { ok: true; project: DesktopProject; keyInHistory: boolean }
  | { ok: false; error: string; needsKey?: boolean };

/** Events the main process pushes to the renderer, as `event: payload`. */
export interface MainEvents extends TerminalEvents {
  "menu:command": MenuCommand;
  "board:state": { projectId: string; state: ConnectionState };
  "board:activity": { projectId: string; entries: ActivityEntry[] };
  /** The project list changed, e.g. a board was renamed. */
  "projects:changed": null;
  "settings:changed": null;
  /** Everything agents do: messages as they stream, state changes and approvals. */
  "agent:event": RuntimeEvent;
  /** A session's status changed: its state, what it needs, or whether the user has seen it. */
  "agent:status": AgentStatus;
  /** Something to tell the user in the window, e.g. an agent failed while they were looking at the app. */
  "app:toast": StatusNotice;
  "supervisor:state": SupervisorState;
  /** Show this session, e.g. after a click on a notification or the menu bar. */
  "app:focusSession": { projectId: string; sessionId: string };
  /** Show this project, and open the card, e.g. after a click on a notification about it. */
  "app:focusCard": { projectId: string; cardId: string | null };
  /** An update check found a newer release, or (null) found none. */
  "app:update": AvailableUpdate | null;
}

/** A newer release of the app than the one running. */
export type AvailableUpdate = { version: string };

/** What the menu bar asks the main window to do. */
export type MenuCommand =
  | "command-palette"
  | "add-project"
  | "toggle-sidebar"
  | "new-card"
  | "new-chat"
  | "find"
  | "close-pane"
  | "reopen-pane"
  | "reset-panes"
  | "switch-project"
  | "previous-project"
  | "next-project"
  | "all-projects"
  | "open-in-vscode"
  | "reveal-project"
  | "open-on-web"
  | "remove-project"
  | `section:${ProjectSection}`
  | `pane:${keyof WorkspacePanes}`;

export type InvokeChannel = keyof MainApi;
export type EventName = keyof MainEvents;

/** Every channel, so the preload bridge can refuse anything else. */
export const INVOKE_CHANNELS: readonly InvokeChannel[] = [
  "app:info",
  "app:update",
  "app:checkForUpdates",
  "app:workspace",
  "app:setWorkspace",
  "projects:list", "projects:chooseFolder", "projects:add", "projects:remove",
  "board:open",
  "board:close",
  "board:dispatch",
  "board:retry",
  "board:setKey",
  "board:get",
  "board:upload",
  "board:wake",
  "settings:open",
  "settings:get",
  "settings:setProject",
  "settings:checkClaude",
  "settings:setProviders",
  "settings:setDefaults",
  "settings:setIconColor",
  "settings:setUserName",
  "settings:setNotifications",
  "agents:list",
  "agents:statuses",
  "agents:seen",
  "agents:start",
  "agents:send",
  "agents:interrupt",
  "agents:stop",
  "agents:approvals",
  "agents:respond",
  "agents:answer",
  "agents:toolCalls",
  "agents:history",
  "agents:subagents",
  "agents:startCard",
  "agents:setModel",
  "overview:get",
  "agents:spend",
  "agents:planUsage",
  "agents:codexPlanUsage",
  "supervisor:state",
  "supervisor:command",
  "supervisor:play",
  "supervisor:pause",
  "supervisor:stop",
  "app:openPath",
  "app:openInVSCode",
  "app:contextMenu",
  "app:confirm",
  "app:setMenuState",
  "app:closeWindow",
  ...TERMINAL_CHANNELS,
  ...FILES_CHANNELS,
  ...GITHUB_CHANNELS,
  ...WORKTREES_CHANNELS,
] satisfies InvokeChannel[];
export const EVENT_NAMES: readonly EventName[] = ["menu:command", "board:state", "board:activity", "projects:changed", "settings:changed", "agent:event", "agent:status", "supervisor:state", "app:focusSession", "app:focusCard", "app:toast", "app:update", ...TERMINAL_EVENTS] satisfies EventName[];

/** What the preload script exposes as `window.kban`. */
export interface DesktopBridge {
  invoke<C extends InvokeChannel>(channel: C, ...args: Parameters<MainApi[C]>): Promise<Awaited<ReturnType<MainApi[C]>>>;
  /** Listens for an event from the main process; returns an unsubscribe function. */
  on<E extends EventName>(event: E, listener: (payload: MainEvents[E]) => void): () => void;
}
