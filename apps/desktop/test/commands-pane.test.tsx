import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { loadCommands, saveCommands } from "../src/renderer/commands";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let CommandsPane: typeof import("../src/renderer/CommandsPane").CommandsPane;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ CommandsPane } = await import("../src/renderer/CommandsPane"));
});
afterAll(() => GlobalRegistrator.unregister());

test("commands are shared across projects and only a run sends the saved prompt and focuses the current supervisor", async () => {
  const calls: unknown[][] = [];
  const focused: string[] = [];
  Object.assign(window, {
    kban: {
      invoke: async (...args: unknown[]) => {
        calls.push(args);
        return { ok: true, state: { sessionId: "supervisor-2" } };
      },
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (id: string, disabled = false) =>
    act(() => root.render(<CommandsPane key={id} projectId={id} disabled={disabled} onFocus={(session) => focused.push(session)} />));
  const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  render("first");
  await click('[title="Star Code review"]');
  await click('[title="Show starred only"]');
  expect(host.querySelectorAll(".cmd-run")).toHaveLength(1);
  render("second", true);
  expect(host.querySelector('[title="Unstar Code review"]')).not.toBeNull();
  await click(".cmd-run");
  expect(calls).toEqual([]);
  render("second");
  await click(".cmd-run");
  expect(calls).toEqual([["supervisor:command", "second", loadCommands(localStorage).commands[0]!.prompt]]);
  expect(focused).toEqual(["supervisor-2"]);
  act(() => root.unmount());
});

test("organizing and editing prompts through the menu never runs a command", async () => {
  localStorage.clear();
  let choice = "Move Up";
  const calls: string[] = [];
  Object.assign(window, {
    kban: {
      invoke: async (channel: string, items: { id?: string; label?: string }[]) => {
        calls.push(channel);
        return items.find((item) => item.label === choice)?.id;
      },
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<CommandsPane projectId="first" disabled={false} onFocus={() => {}} />));
  const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const fill = (selector: string, value: string) => act(() => {
    const input = host.querySelector(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click('[title="Options for Open PR"]');
  expect(host.querySelector(".cmd-run strong")?.textContent).toBe("Open PR");
  await click('[title="New folder"]');
  fill("input", "Git");
  await click('[type="submit"]');
  choice = "Edit Command…";
  await click('[title="Options for Open PR"]');
  fill("textarea", "Create a draft PR");
  act(() => {
    const select = host.querySelector("select")!;
    select.selectedIndex = 1;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click('[type="submit"]');
  expect(host.querySelector<HTMLButtonElement>(".cmd-children .cmd-run")?.title).toBe("Create a draft PR");
  const library = loadCommands(localStorage);
  expect(library.commands[0]).toMatchObject({ name: "Open PR", folderId: library.folders[0]!.id, prompt: "Create a draft PR" });
  expect(calls).toEqual(["app:contextMenu", "app:contextMenu"]);
  act(() => root.unmount());
});

test("arrows visit commands and enter, leave and toggle folders without sending prompts", () => {
  const calls: string[] = [];
  Object.assign(window, { kban: { invoke: async (channel: string) => calls.push(channel) } });
  const command = (id: string, folderId: string | null) => ({ id, name: id, prompt: id, folderId, starred: false });
  saveCommands(localStorage, {
    folders: [{ id: "git", name: "Git" }],
    commands: [command("Review", null), command("Publish", "git")],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<CommandsPane projectId="p" disabled={false} onFocus={() => {}} />));
  const key = (key: string) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  const first = host.querySelector<HTMLButtonElement>(".cmd-run")!;
  const folder = host.querySelector<HTMLButtonElement>(".cmd-folder")!;
  first.focus();
  key("ArrowDown");
  expect(document.activeElement).toBe(folder);
  key("ArrowRight");
  expect(document.activeElement).toBe(host.querySelector(".cmd-children .cmd-run")!);
  key("ArrowLeft");
  expect(document.activeElement).toBe(folder);
  key("ArrowLeft");
  expect(folder.getAttribute("aria-expanded")).toBe("false");
  key("ArrowDown");
  expect(document.activeElement).toBe(folder);
  key("ArrowRight");
  expect(folder.getAttribute("aria-expanded")).toBe("true");
  key("ArrowUp");
  expect(document.activeElement).toBe(first);
  expect(calls).toEqual([]);
  act(() => root.unmount());
  host.remove();
});
