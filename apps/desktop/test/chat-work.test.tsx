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
  return { host, render };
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
