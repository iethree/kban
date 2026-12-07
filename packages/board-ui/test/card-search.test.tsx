import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Card } from "@kban/shared/types";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let CardSearch: typeof import("../src/CardSearch").CardSearch;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ CardSearch } = await import("../src/CardSearch"));
});
afterAll(() => GlobalRegistrator.unregister());

const card = (number: number, title: string): Card => ({
  id: `c${number}`,
  number,
  title,
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  createdAt: 0,
  updatedAt: number,
});
const doc = {
  columns: [{ id: "todo", name: "To do", cardIds: ["c1", "c2", "c3"] }],
  cards: { c1: card(1, "Fix login"), c2: card(2, "Search cards"), c3: card(3, "Login page copy") },
};

function mount(openRequest: object | null = null) {
  const opened: string[] = [];
  const pane = document.createElement("div");
  document.body.append(pane);
  const root = createRoot(pane);
  // Contained, so it opens with show(), which happy-dom supports, rather than showModal().
  act(() => root.render(<CardSearch contained doc={doc} onOpenCard={(id) => opened.push(id)} openRequest={openRequest} />));
  const key = (init: KeyboardEventInit, target: EventTarget = document.body) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  const input = () => pane.querySelector<HTMLInputElement>("dialog[open] input");
  const titles = () => [...pane.querySelectorAll(".search-result-title")].map((el) => el.textContent);
  const type = (value: string) =>
    act(() => {
      const el = input()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const cleanup = () => {
    act(() => root.unmount());
    pane.remove();
  };
  return { pane, opened, key, input, titles, type, cleanup };
}

test("⌘K and / open the search, but not while typing in a field", () => {
  const s = mount();
  expect(s.input()).toBeNull();
  const field = document.createElement("input");
  document.body.append(field);
  s.key({ key: "k", metaKey: true }, field);
  expect(s.input()).toBeNull();
  field.remove();
  s.key({ key: "/" });
  expect(s.input()).not.toBeNull();
  s.cleanup();
});

test("lists matching cards and opens the one picked with the arrow keys", () => {
  const s = mount();
  s.key({ key: "k", ctrlKey: true });
  expect(s.titles()).toEqual(["Login page copy", "Search cards", "Fix login"]);
  s.type("login");
  expect(s.titles()).toEqual(["Login page copy", "Fix login"]);
  s.key({ key: "ArrowDown" }, s.input()!);
  s.key({ key: "Enter" }, s.input()!);
  expect(s.opened).toEqual(["c1"]);
  expect(s.input()).toBeNull();
  s.cleanup();
});

test("says so when nothing matches", () => {
  const s = mount();
  s.key({ key: "/" });
  s.type("zzz");
  expect(s.pane.querySelector(".search-empty")?.textContent).toBe("No cards match.");
  s.cleanup();
});

test("a new open request opens the search, e.g. from the desktop app's Find menu item", () => {
  const s = mount({});
  expect(s.input()).not.toBeNull();
  s.cleanup();
  const closed = mount(null);
  expect(closed.input()).toBeNull();
  closed.cleanup();
});
