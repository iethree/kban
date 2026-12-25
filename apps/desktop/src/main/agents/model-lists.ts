import { homedir } from "node:os";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeModelOptions, MODELS, type ModelOption, type Provider } from "../../ipc/models";

type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

const READ_TIMEOUT_MS = 30_000;

/**
 * The models the installed Claude Code offers, from its `supportedModels()`. Starts Claude Code with
 * no prompt and closes it once it has answered, so no session (and nothing billed) is started.
 * Rejects when Claude Code fails, doesn't answer in time, or offers no model the app can use.
 */
export async function listClaudeModels(query: QueryFn, executable: string, env: Record<string, string | undefined>, clientApp: string): Promise<ModelOption[]> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  // A prompt that never sends a message, ending when the read is done.
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
    await released;
  })();
  const q = query({
    prompt,
    options: { cwd: homedir(), pathToClaudeCodeExecutable: executable, persistSession: false, settingSources: [], env: { ...env, CLAUDE_AGENT_SDK_CLIENT_APP: clientApp } },
  });
  // Drained so the SDK keeps reading Claude Code's output, which carries the answer.
  void (async () => {
    for await (const _ of q);
  })().catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const infos = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Claude Code didn't list its models in time")), READ_TIMEOUT_MS))),
    ]);
    const models = claudeModelOptions(Array.isArray(infos) ? infos : []);
    if (!models.length) throw new Error("Claude Code listed no models");
    return models;
  } finally {
    clearTimeout(timer);
    release();
    q.close();
  }
}

/** Reads one CLI's models; null when it isn't installed or is turned off, so there's nothing to read. */
export type ModelReader = () => Promise<ModelOption[]> | null;

const sameModels = (a: readonly ModelOption[], b: readonly ModelOption[]) =>
  a.length === b.length && a.every((m, i) => m.id === b[i]!.id && m.label === b[i]!.label && m.provider === b[i]!.provider);

/**
 * The models each agent CLI offers, as last read from it. Read again (`refresh`) at launch, when
 * Settings opens and when a CLI is turned on, so a CLI's new models show up without restarting the
 * app. Claude Code's list is the hardcoded MODELS until it has been read, and stays so while reading
 * it fails; Codex's is empty until read. A read that fails keeps the last list that was read.
 */
export class ModelLists {
  private lists: Record<Provider, ModelOption[]> = { claude: [...MODELS], codex: [] };
  private reading: Partial<Record<Provider, Promise<void>>> = {};

  constructor(
    private readonly deps: {
      read: Record<Provider, ModelReader>;
      /** Called when a list changes. */
      onChange: () => void;
      warn?: (message: string, err: unknown) => void;
    },
  ) {}

  get(provider: Provider): ModelOption[] {
    return this.lists[provider];
  }

  /** Reads the given CLIs' models again (both by default); a read already under way is shared. */
  refresh(...providers: Provider[]): Promise<void> {
    const which: Provider[] = providers.length ? providers : ["claude", "codex"];
    return Promise.all(which.map((p) => (this.reading[p] ??= this.read(p).finally(() => delete this.reading[p])))).then(() => {});
  }

  private async read(provider: Provider) {
    const pending = this.deps.read[provider]();
    if (!pending) return;
    try {
      this.set(provider, await pending);
    } catch (err) {
      (this.deps.warn ?? console.warn)(`Couldn't read ${provider === "claude" ? "Claude Code" : "Codex"}'s models`, err);
    }
  }

  private set(provider: Provider, models: ModelOption[]) {
    if (sameModels(models, this.lists[provider])) return;
    this.lists[provider] = models;
    this.deps.onChange();
  }
}
