import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

/**
 * What the supervisor may run with Bash: one read-only `gh` command, so it can look at CI runs, their
 * logs and pull requests itself. Nothing else runs: no other program, no pipes, chaining, redirection,
 * substitutions, variables or env-var prefixes. Commands that change anything on GitHub, push, or
 * print the token are refused; the supervisor asks the user or hands them to a worker.
 *
 * The command is read with a stricter reader than a shell's: anything it doesn't understand is refused.
 */

const PREFIX = "Blocked by the kban app";
const AFTER = "If you need this, ask the user, or hand it to a worker.";

/** Read-only gh commands, by group and action. */
const READ_ONLY: Record<string, Set<string>> = {
  run: new Set(["list", "view"]),
  pr: new Set(["list", "view", "diff", "checks", "status"]),
  issue: new Set(["list", "view", "status"]),
  repo: new Set(["view"]),
  workflow: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  search: new Set(["prs", "issues", "commits", "repos", "code"]),
  auth: new Set(["status"]),
};

/** `gh api` options that take a value as the next word. */
const API_VALUE_OPTIONS = new Set(["-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template", "-p", "--preview", "--cache"]);
/** `gh api` options that take no value. */
const API_FLAGS = new Set(["-i", "--include", "--paginate", "--slurp", "--silent"]);
/** Headers `gh api` may set: ones that pick a format or version, not a method. */
const API_HEADERS = /^(accept|x-github-api-version)\s*:/i;

/**
 * Splits a command into words, or returns why it can't be run. Only plain words and quoted strings
 * are allowed: single quotes as they are, double quotes without `$`, backticks or backslashes.
 */
export function ghWords(src: string): string[] | string {
  const words: string[] = [];
  let word: string | null = null;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t") {
      if (word !== null) words.push(word);
      word = null;
      i++;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return "it has an unclosed quote";
      word = (word ?? "") + src.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const end = src.indexOf('"', i + 1);
      if (end < 0) return "it has an unclosed quote";
      const inner = src.slice(i + 1, end);
      if (/[$`\\]/.test(inner)) return "it has $, ` or \\ inside double quotes; use single quotes";
      word = (word ?? "") + inner;
      i = end + 1;
    } else if (/[A-Za-z0-9_./:=@%+,-]/.test(c)) {
      if (c === "=" && word === null) return "a word starts with =, which zsh expands; quote it";
      word = (word ?? "") + c;
      i++;
    } else if (c === "{") {
      // gh's own placeholders, as in repos/{owner}/{repo}. Anything else could be brace expansion.
      const m = /^\{(owner|repo|branch)\}/.exec(src.slice(i));
      if (!m) return "it has { outside quotes; quote it";
      word = (word ?? "") + m[0];
      i += m[0].length;
    } else if (c === "\n" || c === ";" || c === "&" || c === "|") {
      return "only one command may run: no ;, &&, || , | or newlines";
    } else if (c === "<" || c === ">") {
      return "redirection isn't allowed";
    } else if (c === "$" || c === "`") {
      return "variables and command substitution ($, `) aren't allowed";
    } else if (c === "(" || c === ")") {
      return "subshells aren't allowed";
    } else {
      return `it has ${JSON.stringify(c)} outside quotes; quote it`;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** Why the supervisor may not run this Bash command, or null if it may. */
export function checkSupervisorBash(command: string): string | null {
  const reason = ghDenied(command);
  return reason ? `${PREFIX}: ${reason}.` : null;
}

function ghDenied(command: string): string | null {
  const words = ghWords(command.trim());
  if (typeof words === "string") return `the supervisor may run only a single read-only gh command, and ${words}`;
  const [program, ...args] = words;
  if (program !== "gh") {
    if (program && /^[A-Za-z_][A-Za-z0-9_]*=/.test(program)) return "the supervisor may run only a single read-only gh command, without environment variables before it";
    return `the supervisor may run only a single read-only gh command (gh run view, gh pr view, gh api … and the like), not ${program ?? "an empty command"}`;
  }
  const [group, action] = args;
  if (!group) return "run gh with a command, such as gh run list";
  if (group.startsWith("-")) return `put the gh command first (gh pr view …), not ${group}`;
  if (group === "api") return apiDenied(args.slice(1));

  const cmd = `gh ${group}${action ? ` ${action}` : ""}`;
  const actions = READ_ONLY[group];
  if (!actions || !action || !actions.has(action)) {
    const pushes = (group === "pr" && action === "checkout") || (group === "repo" && action === "sync");
    return pushes
      ? `${cmd} isn't allowed: agents may not check out branches or push. ${AFTER}`
      : `${cmd} isn't a read-only gh command the supervisor may run. It may run: ${allowedList()}, and gh api with GET. ${AFTER}`;
  }
  if (group === "auth" && args.slice(2).some((a) => a === "--show-token" || /^-[a-zA-Z]*t/.test(a))) return "gh auth status --show-token would print the token";
  return null;
}

function apiDenied(args: string[]): string | null {
  let endpoint: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-") {
      if (endpoint !== null) return `gh api takes one endpoint, but got ${endpoint} and ${a}`;
      endpoint = a;
      continue;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    let [flag, value] = eq >= 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, null as string | null];
    // -XGET, -HAccept:…: a short option with its value attached.
    if (value === null && !a.startsWith("--") && a.length > 2 && API_VALUE_OPTIONS.has(a.slice(0, 2))) [flag, value] = [a.slice(0, 2), a.slice(2)];
    if (/^(-f|-F|--field|--raw-field|--input)$/.test(flag) || /^-[a-zA-Z]*[fF]/.test(flag)) {
      return `gh api with -f, -F, --field, --raw-field or --input sends a POST, which can change things on GitHub. Put query parameters in the endpoint ('repos/{owner}/{repo}/actions/runs?per_page=5'). ${AFTER}`;
    }
    if (API_FLAGS.has(flag) && value === null) continue;
    if (!API_VALUE_OPTIONS.has(flag)) {
      if (flag === "--hostname") return "gh api --hostname isn't allowed: the supervisor reads GitHub only";
      if (flag === "--verbose") return "gh api --verbose isn't allowed: it prints request headers";
      return `gh api ${flag} isn't an option the supervisor may use (write each short option separately)`;
    }
    if (value === null) {
      value = args[++i] ?? null;
      if (value === null) return `gh api ${flag} needs a value`;
    }
    if ((flag === "-X" || flag === "--method") && value.toUpperCase() !== "GET") return `gh api with method ${value} can change things on GitHub; only GET is allowed. ${AFTER}`;
    if ((flag === "-H" || flag === "--header") && !API_HEADERS.test(value)) return "gh api may set only the Accept and X-GitHub-Api-Version headers";
  }
  if (endpoint === null) return "gh api needs an endpoint, such as repos/{owner}/{repo}/actions/runs";
  if (endpoint.includes("://")) return "gh api takes a GitHub API path, not a full URL";
  if (/^\/?graphql$/i.test(endpoint)) return `gh api graphql isn't allowed: its queries are sent as fields, which can hold mutations. Use the REST endpoints. ${AFTER}`;
  return null;
}

function allowedList(): string {
  return Object.entries(READ_ONLY)
    .map(([group, actions]) => `gh ${group} ${[...actions].join("/")}`)
    .join(", ");
}

/**
 * A PreToolUse hook for the supervisor: Bash may run a read-only gh command without asking; any
 * other Bash command is refused. Hooks run in every permission mode, and before the project's own
 * allow rules, so neither can widen this.
 */
export const supervisorBashHook: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
  const command = (input.tool_input as { command?: unknown } | undefined)?.command;
  const reason = typeof command === "string" ? checkSupervisorBash(command) : `${PREFIX}: the Bash call has no command.`;
  return {
    hookSpecificOutput: reason
      ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
      : { hookEventName: "PreToolUse", permissionDecision: "allow" },
  };
};
