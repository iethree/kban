import { createContext, useContext } from "react";

/**
 * What the board needs from the app that hosts it. The web app navigates with the History API and
 * reads keys from localStorage; the desktop app supplies its own versions.
 */
export interface BoardPlatform {
  navigate(to: string, options?: { replace?: boolean }): void;
  /** `fetch` for a project's API, sending this client's key if it has one. */
  apiFetch(projectId: string, path: string, init?: RequestInit): Promise<Response>;
  /** Asks before something that can't be undone; the desktop app asks in a native sheet. Defaults to `window.confirm`. */
  confirm?(request: { message: string; detail?: string; confirm: string }): Promise<boolean>;
}

const PlatformContext = createContext<BoardPlatform | null>(null);

export const PlatformProvider = PlatformContext.Provider;

/** Asks the user to confirm, the host app's way. Works without a <PlatformProvider>, with `window.confirm`. */
export function useConfirm(): (request: { message: string; detail?: string; confirm: string }) => Promise<boolean> {
  const platform = useContext(PlatformContext);
  return async (request) =>
    platform?.confirm ? platform.confirm(request) : window.confirm(request.detail ? `${request.message} ${request.detail}` : request.message);
}

export function usePlatform(): BoardPlatform {
  const platform = useContext(PlatformContext);
  if (!platform) throw new Error("Board components need a <PlatformProvider>.");
  return platform;
}
