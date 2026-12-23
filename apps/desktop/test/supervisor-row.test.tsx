import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { fixHappyDom } from "../../../packages/board-ui/test/happy-dom-purify";
import type { DesktopProject, SessionRecord } from "../src/ipc/contract";

/**
 * A project always has a supervisor in its Agents pane. Until its session exists (nothing makes one
 * when a project is added), the pane pins a row that starts it, rather than showing no supervisor.
 */

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let ChatPanel: typeof import("../src/renderer/chat/ChatPanel").ChatPanel;

// What the mocked main process answers, and what it was asked.
let sessions: SessionRecord[] = [];
let play: () => { ok: true; state: { projectId: string; status: "running"; sessionId: string; reason: null } } | { ok: false; error: string };
let calls: { channel: string; args: unknown[] }[] = [];

beforeAll(async () => {
  GlobalRegistrator.register();
  fixHappyDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args });
      switch (channel) {
        case "agents:list":
          return sessions;
        case "agents:subagents":
          return {};
        case "agents:statuses":
          return [];
        case "agents:history":
          return [];
        case "settings:get":
          return { app: {}, projects: [], director: null };
        case "supervisor:play":
          return play();
        default:
          return null;
      }
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ ChatPanel } = await import("../src/renderer/chat/ChatPanel"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  sessions = [];
  calls = [];
});

const project = { id: "p1", title: "New project", repoPath: "/tmp/new", origin: "https://kban.test" } as DesktopProject;

const record = (id: string, role: SessionRecord["role"], title = ""): SessionRecord => ({
  id,
  projectId: "p1",
  cardId: null,
  role,
  cwd: "/tmp/new",
  title,
  state: "idle",
  costUsd: 0,
  error: null,
  forkedFrom: null,
  model: null,
  effort: null,
  provider: "claude",
  externalId: null,
  createdAt: 1,
  updatedAt: 1,
});

async function mount(props: { supervisor?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ChatPanel, { project, ...props })));
  return host;
}

const notStarted = (host: HTMLElement) => host.querySelector<HTMLButtonElement>(".chat-sessions li.is-not-started button");

test("a new project with no sessions shows its supervisor as not started, not 'no sessions'", async () => {
  const host = await mount({ supervisor: true });
  const row = notStarted(host);
  expect(row).not.toBeNull();
  expect(row!.textContent).toContain("Supervisor");
  expect(row!.textContent).toContain("Not started");
  expect(host.querySelector(".chat-empty")).toBeNull();
});

test("the not-started row stays pinned first while only chats and workers exist", async () => {
  sessions = [record("w1", "worker", "#1 Cleanup"), record("c1", "chat", "read the doc")];
  const host = await mount({ supervisor: true });
  const rows = [...host.querySelectorAll(".chat-sessions > li")];
  expect(rows).toHaveLength(3);
  expect(rows[0]!.classList.contains("is-not-started")).toBe(true);
});

test("once the project has a supervisor session, it's listed instead of the not-started row", async () => {
  sessions = [record("w1", "worker", "#1 Cleanup"), record("s1", "supervisor", "Supervisor")];
  const host = await mount({ supervisor: true });
  expect(notStarted(host)).toBeNull();
  expect(host.querySelector(".chat-sessions li.is-supervisor")!.textContent).toContain("Supervisor");
});

test("clicking the row starts the supervisor and opens its chat", async () => {
  play = () => {
    sessions = [record("s1", "supervisor", "Supervisor")];
    return { ok: true, state: { projectId: "p1", status: "running", sessionId: "s1", reason: null } };
  };
  const host = await mount({ supervisor: true });
  await act(async () => notStarted(host)!.click());
  expect(calls.filter((c) => c.channel === "supervisor:play").map((c) => c.args)).toEqual([["p1"]]);
  expect(host.querySelector(".chat-header-title.is-supervisor")).not.toBeNull();
});

test("a supervisor that can't start says why, and the row stays to try again", async () => {
  play = () => ({ ok: false, error: "The board is offline. The supervisor starts once it's back." });
  const host = await mount({ supervisor: true });
  await act(async () => notStarted(host)!.click());
  expect(host.querySelector(".chat-error")!.textContent).toContain("The board is offline");
  expect(notStarted(host)!.disabled).toBe(false);
});

test("the Director's chat, which has no supervisor, shows no supervisor row", async () => {
  const host = await mount();
  expect(notStarted(host)).toBeNull();
  expect(host.querySelector(".chat-empty")).not.toBeNull();
});
