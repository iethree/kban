import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import type { ConnectionState, DesktopProject } from "../src/ipc/contract";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let UnifiedBoard: typeof import("../src/renderer/UnifiedBoard").UnifiedBoard;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ UnifiedBoard } = await import("../src/renderer/UnifiedBoard"));
});
afterAll(() => GlobalRegistrator.unregister());

function board(title: string, color: string, columns: [string, string[]][]): Doc {
  let d = applyOp(emptyDoc(), { type: "init", title, description: "", color, columns: columns.map(([name], i) => ({ id: `${title}-col${i}`, name })) }, 0);
  columns.forEach(([, cards], i) => {
    for (const id of cards) {
      d = applyOp(d, { type: "addCard", columnId: `${title}-col${i}`, card: { id, title: `${title} card ${id}`, description: "", priority: "none", size: "none", assignee: "" } }, 0);
    }
  });
  return d;
}

const open = (doc: Doc | null, patch: Partial<ConnectionState> = {}): ConnectionState => ({
  doc,
  status: "open",
  peers: 1,
  pendingCount: 0,
  keyProblem: null,
  readOnly: false,
  rejected: null,
  ...patch,
});

const project = (id: string, title: string): DesktopProject => ({ id, title, origin: "https://kban.test", repoPath: `/repo/${id}`, hasKey: true, url: "" });

test("the unified board shows every project's cards by role, opens a card in place and writes to its own board", async () => {
  localStorage.clear();
  const alpha = board("Alpha", "#e5484d", [["Todo", ["a1"]], ["Doing", ["a2"]], ["Done", []]]);
  const beta = board("Beta", "#2f9e5b", [["Up next", ["b1"]], ["Shipped", ["b2"]]]);
  const states: Record<string, ConnectionState> = {
    pa: open(alpha),
    pb: open(beta),
    pc: open(null, { status: "offline" }),
  };
  const dispatched: [string, Op][] = [];
  Object.assign(window, {
    kban: {
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === "board:open") return states[args[0] as string];
        if (channel === "board:dispatch") dispatched.push([args[0] as string, args[1] as Op]);
        return [];
      },
      on: () => () => {},
    },
  });

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const sessions: [string, string][] = [];
  await act(async () =>
    root.render(
      <UnifiedBoard
        projects={[project("pa", "Alpha"), project("pb", "Beta"), project("pc", "Gamma")]}
        onOpenSession={(p, s) => sessions.push([p, s])}
      />,
    ),
  );

  const column = (name: string) => host.querySelector<HTMLElement>(`section.column[aria-label="${name}"]`)!;
  const titles = (name: string) => [...column(name).querySelectorAll(".card-title")].map((el) => el.textContent);
  expect([...host.querySelectorAll("section.column")].map((el) => el.getAttribute("aria-label"))).toEqual([
    "Backlog",
    "To do",
    "In progress",
    "Done",
    "Cancelled",
  ]);
  expect(titles("To do")).toEqual(["Alpha card a1", "Beta card b1"]);
  expect(titles("In progress")).toEqual(["Alpha card a2"]);
  expect(titles("Done")).toEqual(["Beta card b2"]);

  // Each card says which project it's from and keeps its own number.
  const b1 = host.querySelector<HTMLElement>('[data-card-id="pb:b1"]')!;
  expect(b1.querySelector(".card-project-name")?.textContent).toBe("Beta");
  expect(b1.querySelector(".card-number")?.textContent).toBe(`#${beta.cards.b1!.number}`);
  expect(b1.getAttribute("aria-label")).toBe(`Beta card b1, #${beta.cards.b1!.number} in Beta`);

  // Columns are shared, so they can't be renamed or deleted here; cards can still be added.
  expect(host.querySelector('[aria-label="Column options"]')).toBeNull();
  expect(host.querySelector('[aria-label="Add column"]')).toBeNull();
  expect(column("To do").querySelector(".add-card")).not.toBeNull();

  // An offline board that never loaded is named, not silently missing.
  expect(host.querySelector(".unified-status")?.textContent).toContain("Gamma offline");

  // Arrow keys move between cards and across columns, as on a single board.
  const a1 = host.querySelector<HTMLElement>('[data-card-id="pa:a1"]')!;
  a1.focus();
  await act(async () => a1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(document.activeElement).toBe(b1);
  await act(async () => b1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(document.activeElement?.closest("section.column")?.getAttribute("aria-label")).toBe("In progress");

  // Clicking a card opens it over the unified board, with its own board's columns.
  await act(async () => b1.click());
  const modal = host.querySelector<HTMLElement>(".card-modal")!;
  expect(modal).not.toBeNull();
  expect(host.querySelector("section.column")).not.toBeNull();
  expect(modal.querySelector(".unified-card-project")?.textContent).toBe("Beta");
  expect([...modal.querySelectorAll<HTMLOptionElement>('select[aria-label="Status"] option')].map((o) => o.textContent)).toEqual([
    "Up next",
    "Shipped",
  ]);

  // Edits in the dialog go to the card's own board, under its own id.
  await act(async () => modal.querySelector<HTMLButtonElement>('[role="radio"][aria-label="High"]')!.click());
  expect(dispatched.at(-1)).toEqual(["pb", { type: "updateCard", id: "b1", patch: { priority: "high" } }]);

  // New cards go to the project picked in the toolbar.
  const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Project for new cards"]')!;
  expect([...picker.options].map((o) => o.textContent)).toEqual(["Alpha", "Beta"]);
  await act(async () => {
    picker.value = "pb";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => modal.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(host.querySelector(".card-modal")).toBeNull();
  await act(async () => column("Done").querySelector<HTMLButtonElement>(".add-card")!.click());
  const composer = column("Done").querySelector<HTMLTextAreaElement>(".composer textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(composer, "Ship it");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const [where, op] = dispatched.at(-1)!;
  expect(where).toBe("pb");
  expect(op).toMatchObject({ type: "addCard", columnId: "Beta-col1", card: { title: "Ship it" } });
  expect(localStorage.getItem("kban.unifiedNewCardProject")).toBe("pb");
  act(() => root.unmount());
});

test("sidebar folders filter both overview modes, including where new cards can go", async () => {
  const { App } = await import("../src/renderer/App");
  localStorage.clear();
  const projects = [project("pa", "Alpha"), project("pb", "Beta")];
  let choice = "";
  Object.assign(window, {
    kban: {
      invoke: async (channel: string, arg: unknown) => {
        if (channel === "app:workspace") return { overview: true, projectId: null, panes: null };
        if (channel === "projects:list") return projects;
        if (channel === "settings:get") return { app: {}, projects: [] };
        if (channel === "app:update") return null;
        if (channel === "overview:get") return projects.map((project) => ({
          project, column: "idle", boardStatus: "open", supervisor: "stopped", needsYou: [],
        }));
        if (channel === "board:open") return open(board(arg === "pa" ? "Alpha" : "Beta", "#e5484d", [["Todo", ["1"]]]));
        if (channel === "app:contextMenu") {
          type Entry = { label?: string; id?: string; submenu?: Entry[] };
          const items = arg as Entry[];
          const entries = items.find((item) => item.label === "Move to Folder")?.submenu ?? items;
          return entries.find((item) => item.label === choice)?.id;
        }
        if (channel === "app:confirm") return true;
        return [];
      },
      on: () => () => {},
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  const titles = (selector: string) => [...host.querySelectorAll(selector)].map((el) => el.textContent);
  const filter = () => host.querySelector<HTMLSelectElement>('[aria-label="Filter by folder"]')!;
  const pick = (label: string) => act(async () => {
    const select = filter();
    select.value = [...select.options].find((o) => o.textContent === label)!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const dragTo = async (from: string, to: string) => {
    const dataTransfer = { setData() {} };
    const drag = (selector: string, type: string) => act(async () => {
      const event = Object.assign(new MouseEvent(type, { bubbles: true }), { dataTransfer });
      host.querySelector(selector)!.dispatchEvent(event);
    });
    await drag(from, "dragstart");
    await drag(to, "dragover");
    await drag(to, "drop");
  };
  const nameFolder = async (name: string) => {
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>('[aria-label="Folder name"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save folder");
  };
  try {
    await act(async () => root.render(<App />));
    expect(titles(".desk-overview-title")).toEqual(["Alpha", "Beta"]);
    await click("New folder");
    await nameFolder(" Team ");
    await pick("Team");
    expect(host.querySelector(".desk-overview .desk-empty")).not.toBeNull();
    choice = "Team";
    await act(async () => host.querySelector('[title="/repo/pb"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(titles(".in-folder .desk-project-title")).toEqual(["Beta"]);
    expect(titles(".desk-overview-title")).toEqual(["Beta"]);
    expect(titles(".desk-overview-count")).toEqual(["1", "0", "0", "0"]);
    await dragTo('[title="/repo/pa"]', ".desk-folder");
    expect(titles(".desk-overview-title")).toEqual(["Alpha", "Beta"]);
    await dragTo('[title="/repo/pa"]', ".desk-projects .is-active");
    expect(titles(".desk-overview-title")).toEqual(["Beta"]);

    await act(async () => host.querySelectorAll<HTMLButtonElement>(".desk-view-switcher-item")[1]!.click());
    expect(titles(".card-title")).toEqual(["Beta card 1"]);
    expect(titles(".unified-new-card-select option")).toEqual(["Beta"]);
    await pick("No folder");
    expect(titles(".card-title")).toEqual(["Alpha card 1"]);
    await pick("All projects");
    expect(titles(".card-title")).toEqual(["Alpha card 1", "Beta card 1"]);
    await pick("Team");
    choice = "Rename Folder…";
    await click("Options for Team");
    await nameFolder("Work");
    expect(filter().selectedOptions[0]?.textContent).toBe("Work");
    choice = "Delete Folder…";
    await click("Options for Work");
    expect(titles(".in-folder")).toEqual([]);
    expect(titles(".card-title")).toEqual(["Alpha card 1", "Beta card 1"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
