import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { emptyDoc } from "@kban/shared/reducer";
import { rovingItem, useRovingFocus } from "../src/lib/useRovingFocus";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let BoardView: typeof import("../src/BoardView").BoardView;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ BoardView } = await import("../src/BoardView"));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
afterAll(() => GlobalRegistrator.unregister());

function mount(element: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

function key(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

function Tabs({ hideLast, disabled }: { hideLast?: boolean; disabled?: boolean }) {
  const navigation = useRovingFocus("horizontal", { disabled });
  return (
    <div {...navigation}>
      <button {...rovingItem}>First</button>
      <button {...rovingItem} disabled>Unavailable</button>
      {!hideLast && <button {...rovingItem}>Last</button>}
      <textarea />
      <div contentEditable tabIndex={0} />
    </div>
  );
}

test("horizontal focus wraps, skips disabled items and resets the tab stop if the row disappears", () => {
  mount(<Tabs />);
  const [first, , last] = host.querySelectorAll("button");
  first!.focus();
  expect(key("ArrowLeft")).toBe(true);
  expect(document.activeElement).toBe(last!);
  expect(first!.tabIndex).toBe(-1);
  expect(last!.tabIndex).toBe(0);
  key("ArrowLeft");
  expect(document.activeElement).toBe(first!);
  last!.focus();
  act(() => root.render(<Tabs hideLast />));
  expect(first!.tabIndex).toBe(0);
});

test("arrows stay with editors, shortcuts, IME composition and drag handlers", () => {
  mount(<Tabs />);
  const first = host.querySelector("button")!;
  first.focus();
  for (const modifier of ["altKey", "metaKey", "ctrlKey", "shiftKey", "isComposing"]) {
    expect(key("ArrowRight", { [modifier]: true })).toBe(false);
  }
  expect(key("ArrowDown")).toBe(false);
  for (const editor of host.querySelectorAll<HTMLElement>("textarea, [contenteditable]")) {
    editor.focus();
    expect(key("ArrowRight")).toBe(false);
    expect(document.activeElement).toBe(editor);
  }
  act(() => root.render(<Tabs disabled />));
  first.focus();
  expect(key("ArrowRight")).toBe(false);
});

test("board arrows follow rows across columns, including short, empty and collapsed columns, and Enter opens", () => {
  const doc = emptyDoc();
  doc.columns = [
    { id: "todo", name: "To do", cardIds: ["a", "b"] },
    { id: "doing", name: "Doing", cardIds: ["c"] },
    { id: "empty", name: "Empty", cardIds: [] },
    { id: "done", name: "Done", cardIds: ["d"] },
  ];
  for (const [number, id] of ["a", "b", "c", "d"].entries()) {
    doc.cards[id] = { id, number, title: id, description: "", priority: "none", size: "none", assignee: "", createdAt: 0, updatedAt: 0 };
  }
  localStorage.setItem("kanban.collapsedColumns.p", '["done"]');
  const opened: string[] = [];
  mount(<BoardView projectId="p" doc={doc} dispatch={() => {}} onOpenCard={(id) => opened.push(id)} />);
  host.querySelector<HTMLElement>('[data-card-id][tabindex="0"]')!.focus();
  const focused = () => document.activeElement?.getAttribute("data-card-id");
  expect(focused()).toBe("a");
  key("ArrowDown");
  expect(focused()).toBe("b");
  key("ArrowRight");
  expect(focused()).toBe("c");
  key("Enter");
  expect(opened).toEqual(["c"]);
  key("ArrowRight");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Collapse Empty");
  key("ArrowRight");
  expect(document.activeElement?.classList.contains("column-expand")).toBe(true);
  act(() => (document.activeElement as HTMLElement).click());
  key("ArrowDown");
  expect(focused()).toBe("d");
  expect(host.querySelectorAll('[data-roving-item][tabindex="0"]')).toHaveLength(1);
});
