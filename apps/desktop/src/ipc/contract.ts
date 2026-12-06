import type { ConnectionState } from "@kban/client/connection";
import type { ActivityEntry } from "@kban/shared/activity";
import type { Op } from "@kban/shared/types";

export type { ConnectionState };

/**
 * The typed boundary between the renderer and the main process. The renderer can only call the
 * channels listed here, through the preload bridge; it never gets Node or Electron APIs itself.
 */

/** Calls the renderer can make, as `channel: (args) => result`. Results arrive as promises. */
export interface MainApi {
  "app:info": () => { version: string; platform: string };
  "projects:list": () => DesktopProject[];
  /** Shows the folder picker; null if the user cancels. */
  "projects:chooseFolder": () => FolderInfo | null;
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
  /** Reconnects closed boards now, e.g. when the window regains focus. */
  "board:wake": () => void;
}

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
export interface MainEvents {
  "menu:command": MenuCommand;
  "board:state": { projectId: string; state: ConnectionState };
  "board:activity": { projectId: string; entries: ActivityEntry[] };
  /** The project list changed, e.g. a board was renamed. */
  "projects:changed": null;
}

export type MenuCommand = "add-project" | "open-settings" | "toggle-sidebar";

export type InvokeChannel = keyof MainApi;
export type EventName = keyof MainEvents;

/** Every channel, so the preload bridge can refuse anything else. */
export const INVOKE_CHANNELS: readonly InvokeChannel[] = [
  "app:info",
  "projects:list", "projects:chooseFolder", "projects:add", "projects:remove",
  "board:open",
  "board:close",
  "board:dispatch",
  "board:retry",
  "board:setKey",
  "board:get",
  "board:wake",
] satisfies InvokeChannel[];
export const EVENT_NAMES: readonly EventName[] = ["menu:command", "board:state", "board:activity", "projects:changed"] satisfies EventName[];

/** What the preload script exposes as `window.kban`. */
export interface DesktopBridge {
  invoke<C extends InvokeChannel>(channel: C, ...args: Parameters<MainApi[C]>): Promise<Awaited<ReturnType<MainApi[C]>>>;
  /** Listens for an event from the main process; returns an unsubscribe function. */
  on<E extends EventName>(event: E, listener: (payload: MainEvents[E]) => void): () => void;
}
