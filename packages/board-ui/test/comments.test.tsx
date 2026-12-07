import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Card, Comment, Op } from "@kban/shared/types";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let CardComments: typeof import("../src/Comments").CardComments;
let CommentCount: typeof import("../src/Card").CommentCount;
let ReadOnlyContext: typeof import("../src/lib/readonly").ReadOnlyContext;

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
