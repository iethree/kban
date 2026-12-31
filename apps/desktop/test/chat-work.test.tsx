import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { fixHappyDom } from "../../../packages/board-ui/test/happy-dom-purify";
import type { ChatItem } from "../src/renderer/chat/model";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let ItemList: typeof import("../src/renderer/chat/ChatPanel").ItemList;

beforeAll(async () => {
  GlobalRegistrator.register();
  fixHappyDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string) => {
      throw new Error(`unexpected ${channel}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ ItemList } = await import("../src/renderer/chat/ChatPanel"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
});

const bash = (id: string, command: string, done = true, isError = false): ChatItem => ({
  kind: "tool",
  id,
  name: "Bash",
  input: { command },
  ...(done ? { result: { text: `output of ${command}`, isError } } : {}),
});

function mount(items: ChatItem[], props: { running?: boolean; live?: boolean; folds?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: ChatItem[]) =>
    act(() => root.render(React.createElement(ItemList, { items: next, running: false, ...props, onOpen: () => {}, onFork: () => {} })));
  render(items);
  return { host, render, unmount: () => act(() => root.unmount()) };
}

const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, " ").trim();

test("a finished run of commands shows as one closed line that opens to the commands, each closed", () => {
  const { host } = mount([bash("t1", "bun test"), bash("t2", "git status", true, true), { kind: "text", id: "a", text: "All done." }]);
  const head = host.querySelector(".chat-work-head")!;
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(text(head)).toContain("Ran 2 commands");
  expect(text(head)).toContain("1 failed");
  expect(host.querySelector(".chat-work-list")).toBeNull();
  expect(text(host.querySelector(".chat-text"))).toBe("All done.");

  click(head);
  const calls = [...host.querySelectorAll(".chat-work-list .chat-tool")] as HTMLDetailsElement[];
  expect(calls.map((c) => text(c.querySelector(".chat-tool-label")))).toEqual(["bun test", "git status"]);
  // Output opens on a click, even a failed command's, inside a run.
  expect(calls.every((c) => !c.open)).toBe(true);
});

test("the run going on now is open and names what it's running, then closes once something follows", () => {
  const live = [bash("t1", "bun test"), bash("t2", "bun run build", false)];
  const { host, render } = mount(live, { running: true });
  expect(host.querySelector(".chat-work-head")!.getAttribute("aria-expanded")).toBe("true");
  expect(text(host.querySelector(".chat-work-now"))).toBe("bun run build");

  render([bash("t1", "bun test"), bash("t2", "bun run build"), { kind: "text", id: "a", text: "Built." }]);
  expect(host.querySelector(".chat-work-head")!.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector(".chat-work-now")).toBeNull();
});

test("a finished turn folds its work under how long it took, leaving the answer in sight", () => {
  const items: ChatItem[] = [
    { kind: "user", id: "u", text: "Fix it" },
    { kind: "text", id: "x", text: "Looking." },
    bash("t1", "bun test"),
    bash("t2", "bun test"),
    { kind: "text", id: "a", text: "Fixed." },
    { kind: "result", id: "r", costUsd: 0.2, durationMs: 133_000 },
  ];
  const { host } = mount(items, { folds: true, live: false });
  const fold = host.querySelector(".chat-fold-head")!;
  expect(text(fold)).toContain("Worked for 2m 13s");
  expect(text(fold)).toContain("Ran 2 commands");
  expect([...host.querySelectorAll(".chat-text")].map(text)).toEqual(["Fixed."]);
  expect(host.querySelector(".chat-work")).toBeNull();

  click(fold);
  expect([...host.querySelectorAll(".chat-text")].map(text)).toEqual(["Looking.", "Fixed."]);
  expect(text(host.querySelector(".chat-fold-body .chat-work-head"))).toContain("Ran 2 commands");
});

test("a working session whose chat ends in a message, a reply or one tool call shows a Working row", () => {
  const user: ChatItem = { kind: "user", id: "u", text: "Fix it" };
  const { host, render } = mount([user], { running: true, folds: true });
  expect(text(host.querySelector(".chat-working"))).toBe("Working");
  expect(host.querySelector(".chat-working .run-eq")).not.toBeNull();

  render([user, { kind: "text", id: "a", text: "Looking." }]);
  expect(host.querySelector(".chat-working")).not.toBeNull();

  render([user, { kind: "text", id: "a", text: "Looking." }, bash("t1", "bun test", false)]);
  expect(host.querySelector(".chat-working")).not.toBeNull();

  // A run of commands carries its own equalizer, so there's no second one.
  render([user, bash("t1", "bun test"), bash("t2", "bun run build", false)]);
  expect(host.querySelector(".chat-working")).toBeNull();
  expect(host.querySelectorAll(".run-eq")).toHaveLength(1);

  // Nor while it's thinking: the thinking row shows it.
  render([user, { kind: "thinking", id: "th", text: "hmm" }]);
  expect(host.querySelector(".chat-working")).toBeNull();
  expect(host.querySelector(".chat-thinking.is-active .run-eq")).not.toBeNull();
});

test("a session that isn't working (finished, or waiting for the user) shows no Working row", () => {
  const items: ChatItem[] = [{ kind: "user", id: "u", text: "Fix it" }, { kind: "text", id: "a", text: "Which file?" }];
  const { host } = mount(items, { running: false, live: true, folds: true });
  expect(host.querySelector(".chat-working")).toBeNull();
  expect(host.querySelector(".run-eq")).toBeNull();
});

test("arrows follow sessions and messages, recall prompts in an empty composer and restore the opened session on return", async () => {
  const { ChatPanel } = await import("../src/renderer/chat/ChatPanel");
  Object.assign(window, { kban: {
    on: () => () => {},
    invoke: async (channel: string) => {
      switch (channel) {
        case "agents:list":
          return ["first", "second"].map((id) => ({ id, title: id, state: "idle", updatedAt: 1 }));
        case "agents:history":
          return [
            { type: "user", uuid: "u", message: { content: "Question" } },
            { type: "assistant", uuid: "a", message: { content: [{ type: "text", text: "Answer" }] } },
          ];
        case "agents:subagents": return {};
        case "agents:statuses": return [];
        case "settings:get": return { app: {}, projects: [] };
        default: throw new Error(channel);
      }
    },
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const project = { id: "p", title: "Kban", repoPath: "/repo", origin: "", url: "", hasKey: true };
  await act(async () => root.render(<ChatPanel project={project} />));
  const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  host.querySelector<HTMLButtonElement>(".chat-sessions button")!.focus();
  key("ArrowDown");
  expect(document.activeElement?.textContent).toContain("second");
  await act(async () => (document.activeElement as HTMLElement).click());
  expect(document.activeElement?.textContent).toContain("Answer");
  key("ArrowUp");
  expect(document.activeElement?.textContent).toBe("Question");
  const input = host.querySelector("textarea")!;
  input.focus();
  act(() => { expect(key("ArrowUp")).toBe(false); });
  expect(input.value).toBe("Question");
  act(() => { expect(key("ArrowDown")).toBe(false); });
  expect(input.value).toBe("");
  typeText(input, "Keep editing");
  expect(key("ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(input);
  click(host.querySelector('[aria-label="All sessions"]'));
  expect(document.activeElement?.textContent).toContain("second");
  act(() => root.unmount());
});

test("agents panel: Shift+F10 opens a session's actions at its row, Escape returns from the chat, New chat goes to the composer", async () => {
  const { ChatPanel } = await import("../src/renderer/chat/ChatPanel");
  const menus: unknown[][] = [];
  Object.assign(window, { kban: {
    on: () => () => {},
    invoke: async (channel: string, ...args: unknown[]) => {
      switch (channel) {
        case "agents:list":
          return ["first", "second"].map((id) => ({ id, title: id, state: "idle", updatedAt: 1 }));
        case "agents:history":
          return [{ type: "user", uuid: "u", message: { content: "Question" } }];
        case "agents:subagents": return {};
        case "agents:statuses": return [];
        case "settings:get": return { app: {}, projects: [] };
        case "app:contextMenu":
          menus.push(args);
          return null;
        default: throw new Error(channel);
      }
    },
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const project = { id: "p", title: "Kban", repoPath: "/repo", origin: "", url: "", hasKey: true };
  await act(async () => root.render(<ChatPanel project={project} />));
  const key = (key: string, init: KeyboardEventInit = {}) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  const second = host.querySelector<HTMLButtonElement>('[data-session-id="second"]')!;
  second.focus();
  await act(async () => void key("F10", { shiftKey: true }));
  expect(menus).toHaveLength(1);
  const [items, at] = menus[0]!;
  expect((items as { label: string }[]).map((i) => i.label)).toContain("Open");
  expect(at).toEqual({ x: expect.any(Number), y: expect.any(Number) });

  await act(async () => second.click());
  expect(document.activeElement?.textContent).toBe("Question");
  // Escape in the composer is the composer's.
  host.querySelector("textarea")!.focus();
  expect(key("Escape")).toBe(true);
  expect(host.querySelector('[aria-label="All sessions"]')).not.toBeNull();
  host.querySelector<HTMLElement>(".chat-user")!.focus();
  await act(async () => void key("Escape"));
  expect(document.activeElement?.getAttribute("data-session-id")).toBe("second");

  // The list was drawn anew on the way back.
  await act(async () => host.querySelector<HTMLElement>('[data-session-id="second"]')!.click());
  click(host.querySelector('[aria-label="New chat"]'));
  expect(document.activeElement).toBe(host.querySelector(".chat-composer textarea"));
  act(() => root.unmount());
});

function typeText(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
  act(() => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const press = async (el: Element, key: string, init?: KeyboardEventInit) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
};

async function openChat(id: string) {
  const { ChatPanel } = await import("../src/renderer/chat/ChatPanel");
  const sent: string[] = [];
  Object.assign(window, { kban: {
    on: () => () => {},
    invoke: async (channel: string, ...args: string[]) => {
      switch (channel) {
        case "agents:list": return [{ id, title: id, state: "running", updatedAt: 1 }];
        case "agents:history": return [
          { type: "user", uuid: "u", message: { content: "First" } },
          { type: "assistant", uuid: "a", message: { content: [{ type: "text", text: "Reply\ncontinued" }] } },
          { type: "user", uuid: "v", message: { content: "Second" } },
        ];
        case "agents:send":
          sent.push(args[1]!);
          return sent.length === 1 ? { ok: false, error: "Try again" } : { ok: true };
        case "agents:subagents": return {};
        case "agents:statuses": return [];
        case "settings:get": return { app: {}, projects: [] };
        case "files:list": return { ok: true, more: false, entries: args[1] === "src" ? [
          { name: "app.ts", kind: "file", path: "src/app.ts" },
          { name: "test file.ts", kind: "file", path: "src/test file.ts" },
        ] : [{ name: "src", kind: "dir", path: "src" }] };
        default: throw new Error(channel);
      }
    },
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const project = { id, title: "Kban", repoPath: "/repo", origin: "", url: "", hasKey: true };
  await act(async () => root.render(<ChatPanel project={project} focus={{ id }} />));
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
  return { host, input: host.querySelector("textarea")!, button, sent, unmount: () => act(() => root.unmount()) };
}

test("prompt history, reuse and quotes keep the session draft separate from new chat", async () => {
  const { host, input, button, unmount } = await openChat("draft");
  await press(input, "ArrowUp");
  expect(input.value).toBe("Second");
  await press(input, "ArrowUp");
  expect(input.value).toBe("First");
  await press(input, "ArrowDown");
  expect(input.value).toBe("Second");
  typeText(input, "Draft");
  click(button("Reuse prompt"));
  expect(input.value).toBe("Draft\n\nFirst");
  click(button("Quote response"));
  expect(input.value).toBe("Draft\n\nFirst\n\n> Reply\n> continued\n\n");
  expect(document.activeElement).toBe(input);
  click(button("New chat"));
  expect(host.querySelector("textarea")!.value).toBe("");
  await act(async () => host.querySelector<HTMLElement>("[data-session-id]")!.click());
  expect(host.querySelector("textarea")!.value).toBe(input.value);
  unmount();
});

test("file references insert relative paths at the caret and don't submit the draft", async () => {
  const { host, input, button, sent, unmount } = await openChat("file");
  typeText(input, "Read please");
  input.setSelectionRange(5, 5);
  await act(async () => button("Reference a repository file").click());
  const filter = host.querySelector("input")!;
  await press(filter, "Enter");
  typeText(filter, "test");
  await press(filter, "Enter");
  expect(input.value).toBe("Read `src/test file.ts` please");
  expect(document.activeElement).toBe(input);
  expect(sent).toEqual([]);
  unmount();
});

test("a failed send keeps the draft without a ghost message, retry queues just once", async () => {
  const { host, input, sent, button, unmount } = await openChat("retry");
  typeText(input, "Continue");
  await press(input, "Enter", { shiftKey: true });
  await press(input, "Enter", { isComposing: true });
  expect(sent).toEqual([]);
  await press(input, "Enter");
  expect(input.value).toBe("Continue");
  expect(host.querySelector(".chat-error")?.textContent).toBe("Try again");
  expect(host.querySelector(".chat-queued")).toBeNull();
  await act(async () => button("Queue message").click());
  expect(input.value).toBe("");
  expect(sent).toEqual(["Continue", "Continue"]);
  expect(host.querySelectorAll(".chat-queued")).toHaveLength(1);
  unmount();
});

test("scrolling up pauses following until Jump to latest", async () => {
  const { host, button, unmount } = await openChat("scroll");
  const log = host.querySelector<HTMLElement>(".chat-log")!;
  Object.defineProperty(log, "scrollHeight", { value: 1250 });
  act(() => { log.dispatchEvent(new Event("scroll")); });
  expect(log.scrollTop).toBe(0);
  click(button("Jump to latest"));
  expect(log.scrollTop).toBe(1250);
  expect(button("Jump to latest")).toBeNull();
  unmount();
});

test("completed fenced code is highlighted and copies exactly, untrusted tags stay inert", async () => {
  const { ChatMarkdown } = await import("../src/renderer/chat/ChatMarkdown");
  const { loadLanguage } = await import("../src/renderer/code/highlight");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const snippet = 'const html = "<script>alert(1)</script>";\n';
  const source = "Example\n\n```ts\n" + snippet + "```\n\n```constructor\nunknown\n```";
  await act(async () => root.render(<ChatMarkdown source={source} thumbnails={false} />));
  expect(host.querySelector(".chat-code")).toBeNull();
  await act(async () => root.render(<ChatMarkdown source={source} />));
  // The language's files load from disk, so wait for them rather than for a set time.
  await act(async () => { await loadLanguage("typescript"); });
  expect(host.querySelector(".hljs-keyword")?.textContent).toBe("const");
  expect(host.querySelector("script")).toBeNull();
  expect(host.querySelectorAll(".chat-code")).toHaveLength(2);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click());
  expect(await navigator.clipboard.readText()).toBe(snippet);
  act(() => root.unmount());
});

test("long prompts and command output expand in place, while copy includes the entire prompt", async () => {
  const prompt = "long ".repeat(150) + "end of prompt";
  const command = "x".repeat(4100) + "end of output";
  const { host, unmount } = mount([{ kind: "user", text: prompt, id: "u" }, bash("command", command)]);
  expect(host.querySelector(".chat-user")?.textContent).not.toContain("end of prompt");
  expect(host.querySelector(".chat-output")?.textContent).not.toContain("end of output");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy prompt"]')!.click());
  expect(await navigator.clipboard.readText()).toBe(prompt);
  click(host.querySelector(".chat-user .chat-expand"));
  click(host.querySelector(".chat-output .chat-expand"));
  expect(host.querySelector(".chat-user")?.textContent).toContain("end of prompt");
  expect(host.querySelector(".chat-output")?.textContent).toContain("end of output");
  unmount();
});
