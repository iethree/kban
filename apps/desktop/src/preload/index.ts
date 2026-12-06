import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { EVENT_NAMES, INVOKE_CHANNELS, type DesktopBridge, type EventName, type InvokeChannel } from "../ipc/contract";

const bridge: DesktopBridge = {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.includes(channel as InvokeChannel)) return Promise.reject(new Error(`Unknown channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(event, listener) {
    if (!EVENT_NAMES.includes(event as EventName)) throw new Error(`Unknown event ${event}`);
    const wrapped = (_: IpcRendererEvent, payload: unknown) => listener(payload as never);
    ipcRenderer.on(event, wrapped);
    return () => {
      ipcRenderer.removeListener(event, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld("kban", bridge);
