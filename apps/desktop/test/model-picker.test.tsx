import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { fixHappyDom } from "../../../packages/board-ui/test/happy-dom-purify";
import type { Providers } from "../src/ipc/models";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let ModelPicker: typeof import("../src/renderer/chat/ModelPicker").ModelPicker;
let ProjectModelPicker: typeof import("../src/renderer/chat/ModelPicker").ProjectModelPicker;

let providers: Providers = { claude: true, codex: true };
const codexModels = [
  { id: "codex:gpt-6", label: "GPT-6", provider: "codex" },
  { id: "codex:gpt-6-mini", label: "GPT-6 Mini", provider: "codex" },
];
let appDefaults = { model: null as string | null, effort: null as string | null };
let projectSettings: Record<string, { model: string | null; effort: string | null }> = {};
let directorSettings = { model: null as string | null, effort: null as string | null };
const calls: unknown[][] = [];

beforeAll(async () => {
  GlobalRegistrator.register();
  fixHappyDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push([channel, ...args]);
      if (channel === "settings:get")
        return {
          app: { providers, codexModels, defaults: appDefaults },
          projects: Object.entries(projectSettings).map(([id, settings]) => ({ project: { id }, settings })),
          director: directorSettings,
        };
      if (channel === "settings:setProject") return {};
      throw new Error(`unexpected ${channel}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ ModelPicker, ProjectModelPicker } = await import("../src/renderer/chat/ModelPicker"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  calls.length = 0;
  appDefaults = { model: null, effort: null };
  projectSettings = {};
  directorSettings = { model: null, effort: null };
});

async function render(props: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    createRoot(host).render(
      React.createElement(ModelPicker, { value: { model: null, effort: null }, inherited: { model: null, effort: null }, onChange: () => {}, ...props }),
    );
  });
  await act(async () => {});
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
  return {
    groups: [...select.querySelectorAll("optgroup")].map((g) => g.label),
    options: [...select.querySelectorAll("option")].map((o) => o.textContent),
  };
}

test("lists both CLIs' models, grouped, when both are on", async () => {
  providers = { claude: true, codex: true };
  const { groups, options } = await render();
  expect(groups).toEqual(["Claude Code", "Codex"]);
  expect(options).toEqual(["Default", "Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5", "GPT-6", "GPT-6 Mini"]);
});

test("a CLI that's off has no models listed", async () => {
  providers = { claude: false, codex: true };
  const { groups, options } = await render();
  expect(groups).toEqual([]);
  expect(options).toEqual(["Default", "GPT-6", "GPT-6 Mini"]);
});

test("a session's picker lists only its CLI's models, and ignores another CLI's default", async () => {
  providers = { claude: true, codex: true };
  const { options } = await render({ provider: "codex", inherited: { model: "claude-opus-5-5", effort: null } });
  expect(options).toEqual(["Default", "GPT-6", "GPT-6 Mini"]);
  const claude = await render({ provider: "claude", inherited: { model: "claude-opus-5-5", effort: null } });
  expect(claude.options[0]).toBe("Default · Opus 5.5");
  expect(claude.options).not.toContain("GPT-6");
});

async function renderProjectPicker(projectId: string) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    createRoot(host).render(React.createElement(ProjectModelPicker, { projectId }));
  });
  await act(async () => {});
  return {
    model: host.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!,
    effort: host.querySelector<HTMLSelectElement>('select[aria-label="Reasoning effort"]')!,
  };
}

test("the agents list's header shows the project's default model, over the app's", async () => {
  providers = { claude: true, codex: true };
  appDefaults = { model: "claude-sonnet-5-5", effort: "high" };
  projectSettings = { p1: { model: "codex:gpt-6", effort: null }, p2: { model: null, effort: null } };
  const { model, effort } = await renderProjectPicker("p1");
  expect(model.value).toBe("codex:gpt-6");
  expect(model.options[0]!.textContent).toBe("App default · Sonnet 5.5");
  expect(effort.value).toBe("");
  expect(effort.options[0]!.textContent).toBe("App default · High");
});

test("picking a model in the header sets the project's default", async () => {
  providers = { claude: true, codex: true };
  projectSettings = { p1: { model: null, effort: null } };
  const { model, effort } = await renderProjectPicker("p1");
  expect(model.value).toBe("");
  await act(async () => {
    model.value = "claude-opus-5-5";
    model.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(calls).toContainEqual(["settings:setProject", "p1", { model: "claude-opus-5-5" }]);
  expect(model.value).toBe("claude-opus-5-5");
  await act(async () => {
    effort.value = "low";
    effort.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(calls).toContainEqual(["settings:setProject", "p1", { effort: "low" }]);
  // Back to the app's default.
  await act(async () => {
    model.value = "";
    model.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(calls).toContainEqual(["settings:setProject", "p1", { model: null }]);
});

test("the Director's header uses the Director's settings", async () => {
  providers = { claude: true, codex: true };
  directorSettings = { model: "claude-haiku-5-5", effort: "max" };
  const { model, effort } = await renderProjectPicker("director");
  expect(model.value).toBe("claude-haiku-5-5");
  expect(effort.value).toBe("max");
});
