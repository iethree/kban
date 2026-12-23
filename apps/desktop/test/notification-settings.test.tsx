import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { fixHappyDom } from "../../../packages/board-ui/test/happy-dom-purify";
import type { NotificationSettings } from "../src/ipc/contract";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let NotificationsSettings: typeof import("../src/renderer/Settings").NotificationsSettings;

let stored: NotificationSettings = { question: true, cardStarted: false, cardFinished: false, allFinished: false };
const calls: unknown[][] = [];

beforeAll(async () => {
  GlobalRegistrator.register();
  fixHappyDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push([channel, ...args]);
      if (channel === "settings:setNotifications") return (stored = { ...stored, ...(args[0] as Partial<NotificationSettings>) });
      throw new Error(`unexpected ${channel}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ NotificationsSettings } = await import("../src/renderer/Settings"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  calls.length = 0;
});

test("each trigger has a switch showing what's stored, and flipping one stores it", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => createRoot(host).render(React.createElement(NotificationsSettings, { notifications: stored })));
  const box = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  expect(["An agent needs you", "A card starts", "A card finishes", "All cards finish"].map((l) => box(l).checked)).toEqual([true, false, false, false]);

  await act(async () => box("All cards finish").click());
  expect(calls).toEqual([["settings:setNotifications", { allFinished: true }]]);
  expect(box("All cards finish").checked).toBe(true);
});
