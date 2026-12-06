/**
 * The typed boundary between the renderer and the main process. The renderer can only call the
 * channels listed here, through the preload bridge; it never gets Node or Electron APIs itself.
 */

/** Calls the renderer can make, as `channel: (args) => result`. Results arrive as promises. */
export interface MainApi {
  "app:info": () => { version: string; platform: string };
}

/** Events the main process pushes to the renderer, as `event: payload`. */
export interface MainEvents {
  "menu:command": MenuCommand;
}

export type MenuCommand = "add-project" | "open-settings" | "toggle-sidebar";

export type InvokeChannel = keyof MainApi;
export type EventName = keyof MainEvents;

/** Every channel, so the preload bridge can refuse anything else. */
export const INVOKE_CHANNELS: readonly InvokeChannel[] = ["app:info"] satisfies InvokeChannel[];
export const EVENT_NAMES: readonly EventName[] = ["menu:command"] satisfies EventName[];

/** What the preload script exposes as `window.kban`. */
export interface DesktopBridge {
  invoke<C extends InvokeChannel>(channel: C, ...args: Parameters<MainApi[C]>): Promise<Awaited<ReturnType<MainApi[C]>>>;
  /** Listens for an event from the main process; returns an unsubscribe function. */
  on<E extends EventName>(event: E, listener: (payload: MainEvents[E]) => void): () => void;
}
