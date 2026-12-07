import type { DesktopBridge } from "../ipc/contract";

/** The preload script's bridge, read when used, so tests that each set their own `window.kban` get theirs. */
const current = () => (window as unknown as { kban: DesktopBridge }).kban;

/** The main process, through the preload script. The only way the renderer reaches Node or Electron. */
export const kban: DesktopBridge = {
  invoke: ((channel, ...args) => current().invoke(channel, ...args)) as DesktopBridge["invoke"],
  on: ((event, listener) => current().on(event, listener)) as DesktopBridge["on"],
};
