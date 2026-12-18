import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { emptyDoc } from "@kban/shared/reducer";
import { saveCommands } from "../src/renderer/commands";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let CommandPalette: typeof import("../src/renderer/CommandPalette").CommandPalette;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ CommandPalette } = await import("../src/renderer/CommandPalette"));
});
afterAll(() => GlobalRegistrator.unregister());

function mount(canSend = true) {
  const calls: unknown[][] = [];
  Object.assign(window, { kban: {
    invoke: async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true, state: { sessionId: "supervisor" } };
    },
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const pane = (label: string) => ({ label, icon: () => null });
  const project = { id: "p", title: "Kban", repoPath: "/path", origin: "", url: "", hasKey: true };
  const doc = emptyDoc();
  doc.cards.a = {
    id: "a", title: "Switch panes", number: 159, description: "", priority: "none", size: "none",
    assignee: "", createdAt: 0, updatedAt: 0,
  };
  saveCommands(localStorage, {
    folders: [],
    commands: [{ id: "c", name: "Publish", prompt: "Open a PR", starred: false, folderId: null }],
  });
  act(() => root.render(
    <CommandPalette projects={[project]} onClose={() => calls.push(["close"])} onProject={(id) => calls.push(["project", id])}
      project={{
        id: project.id, doc, canSend,
        panes: {
          board: pane("Board"), chat: pane("Agents"), terminal: pane("Terminal"),
          code: pane("Code"), github: pane("Pull requests"), commands: pane("Commands"),
        },
        onSession: (id) => calls.push(["session", id]),
        onPane: (id) => calls.push(["pane", id]),
        onCard: (id) => calls.push(["card", id]),
      }} />
  ));
  const input = host.querySelector<HTMLInputElement>("dialog[open] input")!;
  const key = (key: string) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const clean = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { input, key, type, calls, clean };
}

test("focuses search, wraps selection and resets to the best match on input", async () => {
  const { input, key, type, calls, clean } = mount();
  expect(document.activeElement).toBe(input);
  const selected = () => document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent;
  await key("ArrowUp");
  expect(selected()).toContain("#159");
  await key("ArrowDown");
  expect(selected()).toContain("Kban");
  await key("ArrowDown");
  type("trml");
  await key("Enter");
  expect(calls).toEqual([["close"], ["pane", "terminal"]]);
  clean();
});

test("Enter opens a numbered card, switches projects or opens settings", async () => {
  for (const [query, result] of [["#159", ["card", "a"]], ["kbn", ["project", "p"]], ["settings", ["settings:open"]]] as const) {
    const { key, type, calls, clean } = mount();
    type(query);
    await key("Enter");
    expect(calls).toEqual([["close"], [...result]]);
    clean();
  }
});

test("Enter with no results does nothing and Escape dismisses the palette", async () => {
  const { key, type, calls, clean } = mount();
  type("zzz");
  await key("ArrowDown");
  await key("Enter");
  await key("Escape");
  expect(calls).toEqual([["close"]]);
  clean();
});

test("only a writable, connected project sends the saved prompt and focuses the session", async () => {
  for (const allowed of [false, true]) {
    const { key, type, calls, clean } = mount(allowed);
    type("publish");
    expect(calls).toEqual([]);
    await key("Enter");
    expect(calls).toEqual(allowed ? [["supervisor:command", "p", "Open a PR"], ["close"], ["session", "supervisor"]] : []);
    clean();
  }
});
