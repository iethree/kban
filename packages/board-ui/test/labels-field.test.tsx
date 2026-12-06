import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Card } from "@kban/shared/types";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let LabelsField: typeof import("../src/Labels").LabelsField;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ LabelsField } = await import("../src/Labels"));
});
afterAll(() => GlobalRegistrator.unregister());

const card = (id: string, labels?: string[]) =>
  ({ id, number: 1, title: id, description: "", priority: "none", size: "none", assignee: "", labels, createdAt: 0, updatedAt: 0 }) as Card;
const cards = Object.fromEntries([card("a", ["bug", "ui"]), card("b", ["Docs"]), card("me", ["ui"])].map((c) => [c.id, c]));

function mount(labels: string[]) {
  const changes: string[][] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(<LabelsField id="l" labels={labels} cards={cards} colors={undefined} readOnly={false} onChange={(l) => changes.push(l)} onColor={() => {}} />),
  );
  const input = container.querySelector("input")!;
  const type = (text: string) =>
    act(() => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (k: string) => act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
  const options = () => [...container.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  return { changes, container, type, key, options };
}

test("suggests the project's other labels and adds the one picked", () => {
  const f = mount(["ui"]);
  f.type("");
  expect(f.options()).toEqual(["bug1 card", "Docs1 card"]);
  f.key("ArrowDown");
  f.key("Enter");
  expect(f.changes).toEqual([["ui", "bug"]]);
});

test("creates a new label, or joins an existing one typed in another case", () => {
  const f = mount(["ui"]);
  f.type("Needs design");
  expect(f.options()).toEqual(["Create Needs design"]);
  f.key("Enter");
  f.type("docs");
  f.key("Enter");
  expect(f.changes).toEqual([["ui", "Needs design"], ["ui", "Docs"]]);
});

test("backspace in an empty field removes the last label; the chip's button removes its own", () => {
  const f = mount(["ui", "bug"]);
  f.type("");
  f.key("Backspace");
  act(() => (f.container.querySelector('[aria-label="Remove label ui"]') as HTMLElement).click());
  expect(f.changes).toEqual([["ui"], ["bug"]]);
});
