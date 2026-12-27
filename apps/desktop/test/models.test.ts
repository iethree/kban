import { expect, test } from "bun:test";
import {
  availableModels,
  claudeModelName,
  claudeModelOptions,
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
  expect(pickerModels(codex, "claude-opus-5-5").at(-1)).toEqual({ id: "claude-opus-5-5", label: "Opus 5.5", provider: "claude" });
  expect(pickerModels(offered, "codex:gpt-old", "codex").at(-1)).toEqual({ id: "codex:gpt-old", label: "gpt-old", provider: "codex" });
});

test("a Claude model no list names still reads well in the pickers", () => {
  expect(claudeModelName("claude-opus-4-6")).toBe("Opus 4.6");
  expect(claudeModelName("claude-opus-5")).toBe("Opus 5");
  expect(claudeModelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
  expect(claudeModelName("claude-sonnet-5-5[1m]")).toBe("Sonnet 5.5 (1M context)");
  expect(claudeModelName("opus")).toBeNull();
  expect(claudeModelName("us.anthropic.claude-x")).toBeNull();
  expect(modelLabel("claude-opus-5-6", [])).toBe("Opus 5.6");
  expect(modelLabel("my-custom-model", [])).toBe("my-custom-model");
  // A listed model keeps the name its CLI gave it.
  expect(modelLabel("claude-opus-5-6", [{ id: "claude-opus-5-6", label: "Opus 5.6 ✦", provider: "claude" }])).toBe("Opus 5.6 ✦");
});

test("Claude Code's list becomes full ids with its names, without aliases, repeats or older models", () => {
  const infos = [
    { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", description: "Opus 5.6 · For complex work" },
    { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", description: "For complex work" },
    { value: "opus[1m]", resolvedModel: "claude-opus-5-6[1m]", displayName: "Opus 5.6 (1M context)", description: "" },
    { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "" },
    { value: "sonnet", displayName: "Sonnet", description: "an older Claude Code: no resolvedModel" },
    { value: "claude-sonnet-5-5", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "" },
    { value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6", displayName: "Opus 4.6", description: "", overflow: true },
    { value: "claude-haiku-5-5", displayName: "", description: "" },
    "junk",
    null,
    { displayName: "no value" },
  ];
  expect(claudeModelOptions(infos)).toEqual([
    { id: "claude-opus-5-6", label: "Opus 5.6", provider: "claude" },
    { id: "claude-opus-5-6[1m]", label: "Opus 5.6 (1M context)", provider: "claude" },
    { id: "claude-fable-5-2", label: "Fable 5.2", provider: "claude" },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", provider: "claude" },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", provider: "claude" },
  ]);
  // "Default" counts when it names a model no other row does, by the name in its description.
  expect(claudeModelOptions([{ value: "default", resolvedModel: "claude-opus-6", displayName: "Default (recommended)", description: "Opus 6 · Best" }])).toEqual([
    { id: "claude-opus-6", label: "Opus 6", provider: "claude" },
  ]);
  expect(claudeModelOptions([{ value: "default", displayName: "Default" }, { value: "opus", displayName: "Opus" }])).toEqual([]);
});

test("the pickers offer Claude Code's own list when it has been read", () => {
  const claude = [{ id: "claude-opus-5-6", label: "Opus 5.6", provider: "claude" as const }];
  expect(availableModels({ claude: true, codex: true }, [], claude)).toEqual(claude);
  expect(availableModels({ claude: false, codex: true }, [], claude)).toEqual([]);
  // A project's pick Claude Code no longer lists stays in its picker.
  expect(pickerModels(claude, "claude-opus-5-5", "claude")).toEqual([...claude, { id: "claude-opus-5-5", label: "Opus 5.5", provider: "claude" }]);
});
