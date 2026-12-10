import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Card, Comment, Op } from "@kban/shared/types";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let CardComments: typeof import("../src/Comments").CardComments;
let CommentCount: typeof import("../src/Card").CommentCount;
let ReadOnlyContext: typeof import("../src/lib/readonly").ReadOnlyContext;
let CommentNameContext: typeof import("../src/lib/comment-name").CommentNameContext;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ CardComments } = await import("../src/Comments"));
  // Markdown.tsx loads the editor once the page is idle. Load it now, while there's a DOM: loaded
  // after this file removes it, the editor would think it's on a server for every later test.
  await import("../src/MarkdownEditor");
  ({ CommentCount } = await import("../src/Card"));
  ({ ReadOnlyContext } = await import("../src/lib/readonly"));
  ({ CommentNameContext } = await import("../src/lib/comment-name"));
});
afterAll(() => GlobalRegistrator.unregister());

const c = (id: string, by: Comment["by"], text: string, readAt?: number): Comment => ({ id, author: by === "agent" ? "claude" : "", by, text, createdAt: 0, ...(readAt ? { readAt } : {}) });
const card = (comments?: Comment[]) =>
  ({ id: "c1", number: 1, title: "t", description: "", priority: "none", size: "none", assignee: "", comments, createdAt: 0, updatedAt: 0 }) as Card;

function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  act(() => createRoot(container).render(node));
  return container;
}

test("shows the thread, marks agents' comments read on open, and keeps them marked new", () => {
  const ops: Op[] = [];
  const el = mount(<CardComments card={card([c("k1", "user", "Use **v2**"), c("k2", "agent", "On it")])} dispatch={(op) => ops.push(op)} />);
  expect(ops).toEqual([{ type: "readComments", id: "c1", by: "user" }]);
  const items = [...el.querySelectorAll(".comment")];
  expect(items.map((i) => i.querySelector(".comment-author")!.textContent)).toEqual(["Someone", "claude"]);
  expect(items[0]!.querySelector(".comment-body strong")!.textContent).toBe("v2");
  expect(items[0]!.textContent).toContain("Not read by an agent");
  expect(items[1]!.classList.contains("is-fresh")).toBe(true);
});

test("posting a comment sends it as the user's, with the saved name", () => {
  localStorage.setItem("kban:comment-name", "Ryan");
  const ops: Op[] = [];
  const el = mount(<CardComments card={card()} dispatch={(op) => ops.push(op)} />);
  const input = el.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "  Please add tests ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })));
  expect(ops).toHaveLength(1);
  expect(ops[0]).toMatchObject({ type: "addComment", id: "c1", comment: { author: "Ryan", by: "user", text: "Please add tests" } });
  expect(input.value).toBe("");
});

test("viewers without a key see comments but can't add, delete or mark them read", () => {
  const ops: Op[] = [];
  const el = mount(
    <ReadOnlyContext.Provider value={true}>
      <CardComments card={card([c("k2", "agent", "On it")])} dispatch={(op) => ops.push(op)} />
    </ReadOnlyContext.Provider>,
  );
  expect(ops).toEqual([]);
  expect(el.querySelector("textarea")).toBeNull();
  expect(el.querySelector(".comment-delete")).toBeNull();
  expect(el.querySelectorAll(".comment")).toHaveLength(1);
});

test("the card badge counts comments and flags agents' unread ones", () => {
  expect(mount(<CommentCount card={card()} />).textContent).toBe("");
  const read = mount(<CommentCount card={card([c("k1", "agent", "x", 5), c("k2", "user", "y")])} />).firstElementChild!;
  expect([read.textContent, read.classList.contains("is-unread")]).toEqual(["2", false]);
  const unread = mount(<CommentCount card={card([c("k1", "agent", "x")])} />).firstElementChild!;
  expect(unread.classList.contains("is-unread")).toBe(true);
  expect(unread.getAttribute("title")).toBe("1 comment, 1 unread from agents");
});

const setValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const post = (el: HTMLElement, text: string) => {
  const input = el.querySelector("textarea")!;
  setValue(input, text);
  act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })));
};

test("the name field offers the project's assignees and commenters, and takes new names", () => {
  localStorage.setItem("kban:comment-name", "");
  const assigned = { ...card(), id: "c2", assignee: "Ana" } as Card;
  const commented = card([{ id: "k1", author: "Sam", by: "user", text: "hi", createdAt: 0 }, c("k2", "agent", "On it")]);
  const ops: Op[] = [];
  const el = mount(<CardComments card={commented} cards={{ c1: commented, c2: assigned }} dispatch={(op) => ops.push(op)} />);
  const name = el.querySelector<HTMLInputElement>('input[aria-label="Your name"]')!;
  act(() => void name.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  // Agents' names ("claude") aren't offered.
  expect([...el.querySelectorAll(".combobox-name")].map((o) => o.textContent)).toEqual(["Ana", "Sam"]);
  act(() => void (el.querySelector<HTMLElement>('[role="option"]')!.click()));
  expect(name.value).toBe("Ana");
  post(el, "Looks good");
  expect(ops.at(-1)).toMatchObject({ type: "addComment", comment: { author: "Ana", by: "user" } });
  expect(localStorage.getItem("kban:comment-name")).toBe("Ana");

  // A name nobody has used yet.
  act(() => void name.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  setValue(name, "  Jo  ");
  act(() => void name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  post(el, "Me too");
  expect(ops.at(-1)).toMatchObject({ type: "addComment", comment: { author: "Jo", by: "user", text: "Me too" } });
});

test("an app can keep the name itself, e.g. the desktop app's settings", () => {
  localStorage.setItem("kban:comment-name", "Browser name");
  const saved: string[] = [];
  const ops: Op[] = [];
  const el = mount(
    <CommentNameContext.Provider value={{ name: "Ryan", setName: (n) => saved.push(n) }}>
      <CardComments card={card()} dispatch={(op) => ops.push(op)} />
    </CommentNameContext.Provider>,
  );
  const name = el.querySelector<HTMLInputElement>('input[aria-label="Your name"]')!;
  expect(name.value).toBe("Ryan");
  post(el, "Hi");
  expect(ops.at(-1)).toMatchObject({ comment: { author: "Ryan" } });
  act(() => void name.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  setValue(name, "Ryan L");
  act(() => void name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(saved).toEqual(["Ryan L"]);
  expect(localStorage.getItem("kban:comment-name")).toBe("Browser name");
});

test("a comment can be edited in place: Save sends the new text, Escape and Cancel drop it", () => {
  const ops: Op[] = [];
  const el = mount(<CardComments card={card([c("k1", "user", "Use v1", 5)])} dispatch={(op) => ops.push(op)} />);
  const startEdit = () => act(() => void el.querySelector<HTMLButtonElement>(".comment-edit")!.click());
  const editor = () => el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment"]');

  startEdit();
  expect(editor()!.value).toBe("Use v1");
  expect(el.querySelector(".comment-body")).toBeNull();
  setValue(editor()!, "  Use **v2** ");
  act(() => void editor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })));
  expect(ops).toEqual([{ type: "editComment", id: "c1", commentId: "k1", text: "Use **v2**" }]);
  expect(editor()).toBeNull();

  // Escape cancels without closing anything around it.
  startEdit();
  setValue(editor()!, "never mind");
  const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  let reachedOutside = false;
  const outside = () => (reachedOutside = true);
  document.addEventListener("keydown", outside);
  act(() => void editor()!.dispatchEvent(esc));
  document.removeEventListener("keydown", outside);
  expect([editor(), reachedOutside, esc.defaultPrevented]).toEqual([null, false, true]);

  // Unchanged text sends nothing; Cancel drops the change.
  startEdit();
  act(() => void el.querySelector<HTMLButtonElement>(".comment-editor .btn-primary")!.click());
  startEdit();
  setValue(editor()!, "something else");
  act(() => void [...el.querySelectorAll<HTMLButtonElement>(".comment-editor button")].find((b) => b.textContent === "Cancel")!.click());
  expect(ops).toHaveLength(1);
  expect(el.querySelector(".comment-body")!.textContent!.trim()).toBe("Use v1");
});

test("an edited comment says so, and viewers without a key can't edit", () => {
  const edited = { ...c("k1", "agent", "Done", 5), editedAt: 10 };
  const el = mount(<CardComments card={card([edited])} dispatch={() => {}} />);
  expect(el.querySelector(".comment-edited")!.textContent).toBe("edited");
  const viewer = mount(
    <ReadOnlyContext.Provider value={true}>
      <CardComments card={card([edited])} dispatch={() => {}} />
    </ReadOnlyContext.Provider>,
  );
  expect(viewer.querySelector(".comment-edit")).toBeNull();
});
