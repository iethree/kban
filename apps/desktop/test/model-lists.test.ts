import { expect, test } from "bun:test";
import { listClaudeModels, ModelLists, type ModelReader } from "../src/main/agents/model-lists";
import { MODELS, type ModelOption } from "../src/ipc/models";

const opus56: ModelOption = { id: "claude-opus-5-6", label: "Opus 5.6", provider: "claude" };
const gpt6: ModelOption = { id: "codex:gpt-6", label: "GPT-6", provider: "codex" };

/** A fake SDK query: answers supportedModels() and records how it was started and closed. */
function fakeQuery(answer: () => Promise<unknown>) {
  const seen = { options: null as Record<string, unknown> | null, closed: false, sent: 0 };
  const query = ((params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    seen.options = params.options;
    void (async () => {
      for await (const _ of params.prompt) seen.sent++;
    })();
    return {
      supportedModels: answer,
      close: () => void (seen.closed = true),
      async *[Symbol.asyncIterator]() {},
    };
  }) as unknown as Parameters<typeof listClaudeModels>[0];
  return { query, seen };
}

test("Claude Code's models are read without starting a session, then it's closed", async () => {
  const { query, seen } = fakeQuery(async () => [
    { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", description: "Opus 5.6 · Best" },
    { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", description: "" },
    { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" },
  ]);
  const models = await listClaudeModels(query, "/bin/claude", { HOME: "/h" }, "kban-desktop/1.0");
  expect(models).toEqual([opus56, { id: "claude-haiku-5-5", label: "Haiku 5.5", provider: "claude" }]);
  expect(seen.options).toMatchObject({ pathToClaudeCodeExecutable: "/bin/claude", persistSession: false, settingSources: [] });
  expect((seen.options!.env as Record<string, string>).CLAUDE_AGENT_SDK_CLIENT_APP).toBe("kban-desktop/1.0");
  expect(seen.closed).toBe(true);
  expect(seen.sent).toBe(0);
});

test("reading Claude Code's models fails when it errors or lists nothing usable, and still closes it", async () => {
  const failing = fakeQuery(async () => {
    throw new Error("not signed in");
  });
  await expect(listClaudeModels(failing.query, "/bin/claude", {}, "a/1")).rejects.toThrow("not signed in");
  expect(failing.seen.closed).toBe(true);
  const aliases = fakeQuery(async () => [{ value: "default", displayName: "Default" }]);
  await expect(listClaudeModels(aliases.query, "/bin/claude", {}, "a/1")).rejects.toThrow("no models");
});

function lists(read: Partial<Record<"claude" | "codex", ModelReader>>) {
  let changes = 0;
  const warnings: string[] = [];
  const models = new ModelLists({
    read: { claude: read.claude ?? (() => null), codex: read.codex ?? (() => null) },
    onChange: () => changes++,
    warn: (message) => warnings.push(message),
  });
  return { models, changes: () => changes, warnings };
}

test("Claude Code's list is the built-in one until read, then what it reported", async () => {
  const { models, changes } = lists({ claude: async () => [opus56], codex: async () => [gpt6] });
  expect(models.get("claude")).toEqual([...MODELS]);
  expect(models.get("codex")).toEqual([]);
  await models.refresh();
  expect(models.get("claude")).toEqual([opus56]);
  expect(models.get("codex")).toEqual([gpt6]);
  expect(changes()).toBe(2);
  // The same lists again change nothing.
  await models.refresh();
  expect(changes()).toBe(2);
});

test("a read that fails keeps the built-in list, or the last one read", async () => {
  let fail = true;
  const { models, warnings } = lists({
    claude: async () => {
      if (fail) throw new Error("boom");
      return [opus56];
    },
  });
  await models.refresh("claude");
  expect(models.get("claude")).toEqual([...MODELS]);
  expect(warnings).toEqual(["Couldn't read Claude Code's models"]);
  fail = false;
  await models.refresh("claude");
  expect(models.get("claude")).toEqual([opus56]);
  fail = true;
  await models.refresh("claude");
  expect(models.get("claude")).toEqual([opus56]);
});

test("each refresh asks the CLI again, so new models show up; reads under way are shared", async () => {
  let reads = 0;
  let codexList = [gpt6];
  const { models } = lists({
    codex: async () => {
      reads++;
      return codexList;
    },
  });
  await Promise.all([models.refresh("codex"), models.refresh("codex")]);
  expect(reads).toBe(1);
  codexList = [gpt6, { id: "codex:gpt-7", label: "GPT-7", provider: "codex" }];
  await models.refresh("codex");
  expect(reads).toBe(2);
  expect(models.get("codex").map((m) => m.id)).toEqual(["codex:gpt-6", "codex:gpt-7"]);
});

test("a CLI that's off or missing isn't read", async () => {
  const { models, changes } = lists({});
  await models.refresh();
  expect(models.get("claude")).toEqual([...MODELS]);
  expect(changes()).toBe(0);
});
