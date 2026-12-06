import { createContext, useContext } from "react";

/**
 * What the board needs from the app that hosts it. The web app navigates with the History API and
 * reads keys from localStorage; the desktop app supplies its own versions.
 */
export interface BoardPlatform {
  navigate(to: string, options?: { replace?: boolean }): void;
  /** `fetch` for a project's API, sending this client's key if it has one. */
  apiFetch(projectId: string, path: string, init?: RequestInit): Promise<Response>;
}

const PlatformContext = createContext<BoardPlatform | null>(null);

export const PlatformProvider = PlatformContext.Provider;

export function usePlatform(): BoardPlatform {
  const platform = useContext(PlatformContext);
  if (!platform) throw new Error("Board components need a <PlatformProvider>.");
  return platform;
}
