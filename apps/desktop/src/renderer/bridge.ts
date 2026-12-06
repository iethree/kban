import type { DesktopBridge } from "../ipc/contract";

/** The main process, through the preload script. The only way the renderer reaches Node or Electron. */
export const kban = (window as unknown as { kban: DesktopBridge }).kban;
