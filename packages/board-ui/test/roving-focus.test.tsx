import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { emptyDoc } from "@kban/shared/reducer";
import { keyboardMenuAt, rovingItem, useRovingFocus } from "../src/lib/useRovingFocus";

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

test("Shift+F10 or the menu key opens a row's context menu at the row; text fields keep the keys", () => {
  const menus: ({ x: number; y: number } | undefined)[] = [];
  mount(
    <div onContextMenu={(e) => menus.push(keyboardMenuAt(e))}>
      <Tabs />
    </div>,
  );
  const first = host.querySelector("button")!;
  first.focus();
  expect(key("F10", { shiftKey: true })).toBe(true);
  expect(key("ContextMenu")).toBe(true);
  expect(menus).toHaveLength(2);
  expect(menus.every((at) => typeof at?.x === "number" && typeof at.y === "number")).toBe(true);
  // A right-click is not a keyboard menu: it opens at the pointer.
  act(() => void first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  expect(menus[2]).toBeUndefined();
  host.querySelector("textarea")!.focus();
  expect(key("F10", { shiftKey: true })).toBe(false);
  expect(menus).toHaveLength(3);
});

function Log({ onEscape }: { onEscape: () => void }) {
  const navigation = useRovingFocus("list", { initial: "last", onEscape });
  return (
    <div tabIndex={-1} data-testid="log" {...navigation}>
      <p {...rovingItem}>One</p>
      <p {...rovingItem}>Two</p>
      <button type="button">Open file</button>
      <textarea />
    </div>
  );
}

test("arrows step into the rows from a focused container, and Escape goes back from anywhere but a text field", () => {
  let escapes = 0;
  mount(<Log onEscape={() => escapes++} />);
  const log = host.querySelector<HTMLElement>('[data-testid="log"]')!;
  log.focus();
  expect(key("ArrowDown")).toBe(true);
  expect(document.activeElement?.textContent).toBe("Two");
  key("ArrowUp");
  expect(document.activeElement?.textContent).toBe("One");
  expect(key("Escape")).toBe(true);
  host.querySelector("button")!.focus();
  key("Escape");
  expect(escapes).toBe(2);
  host.querySelector("textarea")!.focus();
  expect(key("Escape")).toBe(false);
  log.focus();
  expect(key("Escape", { shiftKey: true })).toBe(false);
  expect(escapes).toBe(2);
});

test("an open card's priority and size are radio groups: one tab stop on the checked option, arrows pick", async () => {
  const { CardModal } = await import("../src/CardModal");
  const column = { id: "todo", name: "To do", cardIds: ["a"] };
  let card = { id: "a", number: 1, title: "A", description: "", priority: "none", size: "m", assignee: "", createdAt: 0, updatedAt: 0 } as import("@kban/shared/types").Card;
  const render = () =>
    act(() =>
      root.render(
        <CardModal
          card={card}
          column={column}
          columns={[column]}
          cards={{ a: card }}
          onClose={() => {}}
          dispatch={(op) => {
            if (op.type === "updateCard") card = { ...card, ...op.patch };
          }}
        />,
      ),
    );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render();
  const group = (label: string) => [...host.querySelectorAll<HTMLElement>(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`)];
  const stops = (label: string) => group(label).filter((r) => r.tabIndex === 0);
  expect(stops("Size").map((r) => r.getAttribute("aria-label"))).toEqual(["M"]);
  expect(stops("Priority")).toHaveLength(1);
  expect(stops("Priority")[0]!.getAttribute("aria-checked")).toBe("true");
  stops("Size")[0]!.focus();
  key("ArrowRight");
  render();
  expect(card.size).toBe("l");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("L");
  expect(stops("Size").map((r) => r.getAttribute("aria-label"))).toEqual(["L"]);
});
