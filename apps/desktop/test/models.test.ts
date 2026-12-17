import { expect, test } from "bun:test";
import {
  availableModels,
  cliModel,
  MODELS,
  modelLabel,
  normalizeChoice,
  normalizeModel,
  normalizeProviders,
  pickerModels,
  providerFor,
  providerOf,
  resolveChoice,
  resolveChoiceFor,
} from "../src/ipc/models";

test("the most specific level that picked something wins, for model and effort separately", () => {
  const session = { model: null, effort: "low" as const };
  const project = { model: "claude-sonnet-5-5", effort: "high" as const };
  const app = { model: "claude-opus-5-5", effort: "max" as const };
  expect(resolveChoice(session, project, app)).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
  expect(resolveChoice({ model: null, effort: null }, { model: null, effort: null })).toEqual({ model: null, effort: null });
});

test("model ids are checked; custom ids Claude Code may know pass", () => {
  expect(normalizeModel(" claude-opus-5-5 ")).toBe("claude-opus-5-5");
  expect(normalizeModel("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5[1m]");
  expect(normalizeModel("opus")).toBe("opus");
  expect(normalizeModel("")).toBeNull();
  expect(normalizeModel("a b")).toBeNull();
  expect(normalizeModel(42)).toBeNull();
});

test("a patch keeps what it doesn't mention", () => {
  expect(normalizeChoice({ effort: "medium" }, { model: "m", effort: null })).toEqual({ model: "m", effort: "medium" });
  expect(normalizeChoice({ model: null }, { model: "m", effort: "low" })).toEqual({ model: null, effort: "low" });
  expect(normalizeChoice("junk")).toEqual({ model: null, effort: null });
});

test("a model's CLI: Codex's models are stored as codex:<id>, everything else is Claude Code's", () => {
  expect(providerOf("codex:gpt-6")).toBe("codex");
  expect(providerOf("claude-opus-5-5")).toBe("claude");
  expect(providerOf("opus")).toBe("claude");
  expect(providerOf(null)).toBeNull();
  expect(cliModel("codex:gpt-6")).toBe("gpt-6");
  expect(cliModel("claude-opus-5-5")).toBe("claude-opus-5-5");
  expect(normalizeModel("codex:gpt-6.3-astra")).toBe("codex:gpt-6.3-astra");
  expect(modelLabel("codex:gpt-6", [{ id: "codex:gpt-6", label: "GPT-6", provider: "codex" }])).toBe("GPT-6");
  expect(modelLabel("codex:gpt-7")).toBe("gpt-7");
});

test("a session only inherits models its CLI runs", () => {
  const project = { model: "claude-sonnet-5-5", effort: "high" as const };
  const app = { model: "codex:gpt-6", effort: null };
  expect(resolveChoiceFor("codex", { model: null, effort: null }, project, app)).toEqual({ model: "codex:gpt-6", effort: "high" });
  expect(resolveChoiceFor("claude", { model: null, effort: null }, project, app)).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
  expect(resolveChoiceFor("codex", project)).toEqual({ model: null, effort: "high" });
});

test("a new session's CLI, and the models offered, follow which CLIs are on", () => {
  const both = { claude: true, codex: true };
  expect(providerFor("codex:gpt-6", both)).toBe("codex");
  expect(providerFor(null, both)).toBe("claude");
  expect(providerFor(null, { claude: false, codex: true })).toBe("codex");
  expect(providerFor("codex:gpt-6", { claude: true, codex: false })).toBeNull();
  expect(providerFor(null, { claude: false, codex: false })).toBeNull();

  const codex = [{ id: "codex:gpt-6", label: "GPT-6", provider: "codex" as const }];
  expect(availableModels(both, codex)).toEqual([...MODELS, ...codex]);
  expect(availableModels({ claude: false, codex: true }, codex)).toEqual(codex);
  expect(availableModels({ claude: true, codex: false }, codex)).toEqual([...MODELS]);
  expect(normalizeProviders({ codex: false, claude: "yes" })).toEqual({ claude: true, codex: false });
});

test("a picker lists one CLI's models when asked, and keeps a pick that's no longer offered", () => {
  const codex = [{ id: "codex:gpt-6", label: "GPT-6", provider: "codex" as const }];
  const offered = [...MODELS, ...codex];
  expect(pickerModels(offered, null, "codex")).toEqual(codex);
  expect(pickerModels(offered, null)).toEqual(offered);
  expect(pickerModels(codex, "claude-opus-5-5").at(-1)).toEqual({ id: "claude-opus-5-5", label: "claude-opus-5-5", provider: "claude" });
  expect(pickerModels(offered, "codex:gpt-old", "codex").at(-1)).toEqual({ id: "codex:gpt-old", label: "gpt-old", provider: "codex" });
});
