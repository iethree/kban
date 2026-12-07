import type { HookInput, Options } from "@anthropic-ai/claude-agent-sdk";

/**
 * Which of `tools` the session's PreToolUse hooks allow without asking. Checks too that none is in
 * `allowedTools`, where it would keep canUseTool from seeing it (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED).
 */
export async function autoApproved(options: Options, tools: string[]): Promise<string[]> {
  if (options.allowedTools?.length) throw new Error(`allowedTools shadows canUseTool: ${options.allowedTools.join(", ")}`);
  const allowed: string[] = [];
  for (const tool of tools) {
    const input = { hook_event_name: "PreToolUse", tool_name: tool, tool_input: {}, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "/" } as unknown as HookInput;
    for (const matcher of options.hooks?.PreToolUse ?? []) {
      for (const hook of matcher.hooks) {
        const out = (await hook(input, "t1", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
        if (out.hookSpecificOutput?.permissionDecision === "allow" && !allowed.includes(tool)) allowed.push(tool);
      }
    }
  }
  return allowed;
}

/** What the session's PreToolUse hooks decide about one tool call: "allow", "deny" (with the reason), or null. */
export async function preToolUse(options: Options, tool: string, toolInput: Record<string, unknown>, cwd = "/"): Promise<{ decision: string; reason?: string } | null> {
  const input = { hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd } as unknown as HookInput;
  let result: { decision: string; reason?: string } | null = null;
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const out = (await hook(input, "t1", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      const decision = out.hookSpecificOutput?.permissionDecision;
      if (decision === "deny") return { decision, reason: out.hookSpecificOutput?.permissionDecisionReason };
      if (decision) result = { decision };
    }
  }
  return result;
}
