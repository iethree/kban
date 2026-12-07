import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Keeps a worker from pushing, or from changing the branch its work lands on, whatever the permission
 * mode. Workers are told not to in their prompt; this stops them if they try anyway. Checked by a
 * PreToolUse hook on every tool call, so it only sees the agent's commands: the app's own landing
 * queue runs git itself and isn't affected.
 *
 * It reads shell commands the way a shell would, well enough to find git and gh in them (after `cd`,
 * `-C`, `sh -c`, `$(…)` and the like), and it refuses when it can't tell what a command does.
 */
export interface GitGuard {
  /** The directory the worker owns: its worktree, or the repository for a worker in the main checkout. */
  root: string;
  /** The branch the work lands on. Null: whatever is checked out in `root`, read when needed. */
  base: string | null;
  /** `root` is the worker's own worktree, so `base` is checked out somewhere else. */
  worktree: boolean;
  /** Plain pushes are allowed (a worker in the main checkout with "push after landing" on). Force pushes never are. */
  allowPush: boolean;
}

/** What the guard asks git about the disk. Tests pass a fake. */
export interface GuardProbe {
  /** Whether `dir` belongs to the same repository as the guard's root (any of its worktrees). */
  sameRepo(dir: string): Promise<boolean>;
  /** The branch checked out in `dir`, or null if HEAD is detached. */
  currentBranch(dir: string): Promise<string | null>;
}

const PREFIX = "Blocked by the kban app";

/** The reason a tool call is refused, for the agent, or null when it may run. */
export async function checkToolUse(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
  guard: GitGuard,
  probe: GuardProbe = gitProbe(guard.root),
): Promise<string | null> {
  const reason = await deniedFor(tool, input, cwd, guard, probe).catch((err) => `the command couldn't be checked (${err instanceof Error ? err.message : String(err)})`);
  if (!reason) return null;
  const after = guard.worktree
    ? `Commit on your own branch and call card_done: the app rebases your commit onto ${guard.base ?? "the base branch"} and lands it (and pushes it, if the project is set to).`
    : "Commit on the checked-out branch and call card_done; leave rewriting history (and pushing, unless you were told to push) to the user.";
  return `${PREFIX}: ${reason}. ${after} If you really need this, ask with request_human.`;
}

async function deniedFor(tool: string, input: Record<string, unknown>, cwd: string, guard: GitGuard, probe: GuardProbe): Promise<string | null> {
  if (typeof input.command === "string") return checkShell(input.command, cwd, guard, probe);
  if (WRITE_TOOLS.has(tool)) {
    for (const key of ["file_path", "notebook_path", "path"]) {
      const p = input[key];
      if (typeof p === "string" && inGitDir(p, cwd, guard.root)) return `${tool} can't write inside a .git folder`;
    }
  }
  return null;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// ---------------------------------------------------------------------------------------------
// Reading shell commands

export interface Word {
  text: string;
  /** Has a `$` expansion, a command substitution or a glob, so its value isn't known. */
  dynamic: boolean;
}

export interface SimpleCommand {
  words: Word[];
  /** Files written by `>`, `>>` and the like. */
  outputs: Word[];
  /** Here-document bodies. */
  heredocs: string[];
  /** Commands inside `$(…)`, backticks and `<(…)` in this command. */
  nested: string[];
}

/** Splits a shell command into simple commands, or null if it can't (an unclosed quote, say). */
export function parseShell(src: string): SimpleCommand[] | null {
  const commands: SimpleCommand[] = [];
  const blank = (): SimpleCommand => ({ words: [], outputs: [], heredocs: [], nested: [] });
  let cmd = blank();
  let word: Word | null = null;
  let target: "none" | "output" | "input" | "heredoc" = "none";
  let heredocStrip = false;
  const heredocs: { delim: string; strip: boolean; cmd: SimpleCommand }[] = [];
  const cur = () => (word ??= { text: "", dynamic: false });

  const endWord = () => {
    if (!word) return;
    if (target === "output") cmd.outputs.push(word);
    else if (target === "heredoc") heredocs.push({ delim: word.text, strip: heredocStrip, cmd });
    else if (target === "none") cmd.words.push(word);
    target = "none";
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (cmd.words.length || cmd.outputs.length || cmd.nested.length) commands.push(cmd);
    cmd = blank();
  };
  const readHeredocs = (from: number) => {
    let pos = from;
    for (const h of heredocs) {
      const body: string[] = [];
      while (pos < src.length) {
        const nl = src.indexOf("\n", pos);
        const line = src.slice(pos, nl < 0 ? src.length : nl);
        pos = nl < 0 ? src.length : nl + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        body.push(line);
      }
      h.cmd.heredocs.push(body.join("\n"));
    }
    heredocs.length = 0;
    return pos;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      if (src[i + 1] !== "\n") cur().text += src[i + 1] ?? "";
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      cur().text += src.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const w = cur();
      let j = i + 1;
      for (;;) {
        const d = src[j];
        if (d === undefined) return null;
        if (d === '"') break;
        if (d === "\\" && j + 1 < src.length && '"\\$`\n'.includes(src[j + 1]!)) {
          if (src[j + 1] !== "\n") w.text += src[j + 1];
          j += 2;
        } else if (d === "$" && src[j + 1] === "(") {
          const end = closingParen(src, j + 1);
          if (end < 0) return null;
          cmd.nested.push(src.slice(j + 2, end));
          w.dynamic = true;
          j = end + 1;
        } else if (d === "`") {
          const end = closingBacktick(src, j);
          if (end < 0) return null;
          cmd.nested.push(src.slice(j + 1, end));
          w.dynamic = true;
          j = end + 1;
        } else {
          if (d === "$") w.dynamic = true;
          w.text += d;
          j++;
        }
      }
      i = j + 1;
    } else if (c === "`") {
      const end = closingBacktick(src, i);
      if (end < 0) return null;
      cmd.nested.push(src.slice(i + 1, end));
      cur().dynamic = true;
      i = end + 1;
    } else if (c === "$") {
      const w = cur();
      w.dynamic = true;
      if (src[i + 1] === "(") {
        const end = closingParen(src, i + 1);
        if (end < 0) return null;
        cmd.nested.push(src.slice(i + 2, end));
        i = end + 1;
      } else if (src[i + 1] === "{") {
        const end = src.indexOf("}", i);
        if (end < 0) return null;
        w.text += src.slice(i, end + 1);
        i = end + 1;
      } else {
        w.text += c;
        i++;
      }
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else if (c === "\n") {
      endCommand();
      i = readHeredocs(i + 1);
    } else if (c === "#" && !word) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === ";" || c === "|" || c === "(" || c === ")") {
      endCommand();
      i++;
    } else if (c === "&" && src[i + 1] !== ">") {
      endCommand();
      i++;
    } else if (c === "<" || c === ">" || c === "&") {
      // A file descriptor number right before the operator, as in 2>&1, isn't a word.
      const fd = word as Word | null; // (assigned in closures, so TypeScript can't follow it)
      if (fd && /^\d+$/.test(fd.text) && !fd.dynamic) word = null;
      else endWord();
      if ((c === "<" || c === ">") && src[i + 1] === "(") {
        const end = closingParen(src, i + 1);
        if (end < 0) return null;
        cmd.nested.push(src.slice(i + 2, end));
        i = end + 1;
      } else if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
        heredocStrip = src[i + 2] === "-";
        target = "heredoc";
        i += heredocStrip ? 3 : 2;
      } else {
        target = c === "<" && src[i + 1] !== ">" ? "input" : "output";
        i++;
        while (i < src.length && "<>&|".includes(src[i]!)) i++;
      }
    } else {
      const w = cur();
      w.text += c;
      if (c === "*" || c === "?" || c === "[") w.dynamic = true;
      i++;
    }
  }
  endCommand();
  readHeredocs(src.length);
  return commands;
}

/** The index of the `)` closing the `(` at `open`, skipping quotes; -1 if there's none. */
function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "'") {
      i = src.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === "\\") i++;
      if (i >= src.length) return -1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

function closingBacktick(src: string, open: number): number {
  for (let i = open + 1; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------
// Finding git and gh in commands

/** Words that can come before the command itself. */
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time", "case", "esac", "function"]);
/** Commands that run the command given in their arguments. Any git or gh in their arguments counts. */
const WRAPPERS = new Set([
  "env", "command", "builtin", "exec", "sudo", "doas", "nice", "nohup", "time", "timeout", "gtimeout", "stdbuf", "xargs", "find",
  "fd", "parallel", "watch", "caffeinate", "arch", "ionice", "chronic", "unbuffer", "script", "jj", "flock", "setsid", "unshare",
]);
/** Commands that run a shell command given as a string. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "su"]);
/** Commands that only read the files they're given. */
const READERS = new Set([
  "cat", "less", "more", "head", "tail", "ls", "stat", "file", "wc", "grep", "egrep", "fgrep", "rg", "ag", "diff", "cmp",
  "readlink", "realpath", "du", "tree", "find", "fd", "bat", "od", "hexdump", "xxd", "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "echo", "printf", "test", "[",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAX_DEPTH = 8;

async function checkShell(src: string, cwd: string | null, guard: GitGuard, probe: GuardProbe, depth = 0): Promise<string | null> {
  if (depth > MAX_DEPTH) return "the command nests too deeply to check";
  if (/GIT_CONFIG_(COUNT|KEY|VALUE|PARAMETERS)/.test(src)) return "it changes GIT_CONFIG_* variables, which the app uses to block pushes";
  const commands = parseShell(src);
  if (!commands) return /\b(git|gh)\b/.test(src) ? "the command couldn't be read (an unclosed quote?), so it couldn't be checked" : null;
  // GIT_DIR and friends point git somewhere else; treat every git command as outside the worker's directory.
  const pointed = /\bGIT_(DIR|WORK_TREE|COMMON_DIR)\b/.test(src);

  let dir: string | null = cwd;
  for (const cmd of commands) {
    for (const nested of cmd.nested) {
      const reason = await checkShell(nested, dir, guard, probe, depth + 1);
      if (reason) return reason;
    }
    const words = cmd.words;
    let at = 0;
    while (at < words.length && (KEYWORDS.has(words[at]!.text) || ASSIGNMENT.test(words[at]!.text))) at++;
    const head = words[at];

    if (cmd.outputs.some((out) => writesGit(out, dir, guard.root))) return "it writes inside a .git folder";
    if (!head) continue;
    const name = basename(head.text);

    if (name === "cd" || name === "pushd" || name === "popd") {
      const arg = words.slice(at + 1).find((w) => !w.text.startsWith("-"));
      const to = arg && !arg.dynamic ? expandHome(arg.text) : null;
      if (name === "popd" || (arg && !to) || to === "-") dir = null;
      else if (!to) dir = homedir();
      else dir = isAbsolute(to) ? to : dir && resolve(dir, to);
      continue;
    }

    // Which words start a git or gh command: the command itself, or any word under a wrapper like `env` or `xargs`.
    const starts = WRAPPERS.has(name) ? words.map((_, n) => n).filter((n) => n >= at) : [at];
    for (const n of starts) {
      const w = words[n]!;
      const tool = basename(w.text);
      if (tool === "git") {
        const reason = await checkGit(words.slice(n + 1), pointed ? null : dir, guard, probe, depth);
        if (reason) return reason;
      } else if (tool === "gh") {
        const reason = checkGh(words.slice(n + 1));
        if (reason) return reason;
      } else if (SHELLS.has(tool) && (n === at || WRAPPERS.has(name))) {
        // `sh -c '…'`, `eval "…"`, `bash <<EOF`: check what they run.
        for (const arg of [...words.slice(n + 1).map((a) => a.text), ...cmd.heredocs]) {
          const reason = await checkShell(arg, dir, guard, probe, depth + 1);
          if (reason) return reason;
        }
      }
    }

    if (!READERS.has(name) && name !== "git") {
      for (const w of words.slice(at + 1)) {
        if (!w.text.startsWith("-") && writesGit(w, dir, guard.root)) return `${name} would change files inside a .git folder`;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// git

/** git commands that never change refs, the index or the working tree. */
const READ_ONLY = new Set([
  "status", "log", "show", "diff", "diff-tree", "diff-index", "diff-files", "rev-parse", "rev-list", "merge-base", "shortlog",
  "blame", "annotate", "ls-tree", "ls-files", "ls-remote", "cat-file", "grep", "for-each-ref", "show-ref", "show-branch",
  "describe", "name-rev", "cherry", "whatchanged", "range-diff", "help", "version", "var", "check-ignore", "check-attr",
  "check-ref-format", "verify-commit", "verify-tag", "count-objects", "patch-id", "format-patch", "fsck",
]);

/** git's own commands. Anything else could be an alias (for push, say), so it's refused. */
const KNOWN = new Set([
  ...READ_ONLY,
  "add", "am", "apply", "archive", "bisect", "branch", "bundle", "checkout", "checkout-index", "cherry-pick", "clean", "clone",
  "column", "commit", "commit-graph", "commit-tree", "config", "fetch", "gc", "hash-object", "init", "interpret-trailers",
  "maintenance", "merge", "merge-file", "merge-tree", "mergetool", "difftool", "mktree", "mv", "notes", "pull", "push", "read-tree",
  "rebase", "reflog", "remote", "repack", "replace", "rerere", "reset", "restore", "revert", "rm", "sparse-checkout", "stash",
  "submodule", "switch", "symbolic-ref", "tag", "update-index", "update-ref", "worktree", "write-tree", "prune", "lfs", "subtree",
  "send-pack", "http-push", "filter-branch", "filter-repo", "fast-import", "request-pull", "stripspace", "unpack-objects",
  "pack-objects", "index-pack", "prune-packed",
]);

/** Commands that rewrite many refs at once, or from a stream. */
const REWRITERS = new Set(["filter-branch", "filter-repo", "fast-import"]);

/** Config keys that make git run a command, or rename one (an alias for push, say). */
const RISKY_CONFIG = /^(alias\.|include\.|includeif\.|core\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy)$|sequence\.editor$|url\..*\.(pushinsteadof|insteadof)$|remote\..*\.(pushurl|url|push|receivepack)$|.*\.(cmd|command|textconv|helper|driver|tool|program)$)/i;

/** git global options that take a value as the next word. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--list-cmds", "--attr-source"]);

async function checkGit(args: Word[], at: string | null, guard: GitGuard, probe: GuardProbe, depth: number): Promise<string | null> {
  let dir = at;
  let i = 0;
  for (; i < args.length; i++) {
    const { text, dynamic } = args[i]!;
    if (!text.startsWith("-")) break;
    const [flag, inline] = text.startsWith("--") && text.includes("=") ? [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)] : [text, null];
    const value = inline ?? (GIT_VALUE_OPTIONS.has(flag) ? args[++i] : undefined);
    const valueText = typeof value === "string" ? value : value?.text;
    const valueDynamic = dynamic || (typeof value === "object" && value.dynamic);
    if (flag === "-C") dir = dir && valueText !== undefined && !valueDynamic ? resolve(dir, expandHome(valueText)) : null;
    else if (flag === "-c" || flag === "--config-env") {
      if (valueText === undefined || valueDynamic) return "git -c with a value the app can't read";
      if (RISKY_CONFIG.test(valueText.split("=")[0]!)) return `git -c ${valueText.split("=")[0]} isn't allowed`;
    } else if (flag === "--git-dir" || flag === "--work-tree" || flag === "--bare") dir = null;
  }
  const sub = args[i];
  if (!sub) return null;
  if (sub.dynamic) return "the git command is a variable, so it couldn't be checked";
  const name = sub.text;
  const rest = args.slice(i + 1);
  const texts = rest.map((w) => w.text);

  if (name === "push" || name === "send-pack" || name === "http-push" || ((name === "subtree" || name === "lfs") && texts.includes("push"))) {
    return checkPush(rest, guard);
  }
  if (!KNOWN.has(name)) return `"git ${name}" isn't a git command the app knows (it could be an alias), so it's refused`;
  if (REWRITERS.has(name)) return `git ${name} rewrites branches`;
  if (name === "config" && !rest.some((w) => /^(--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(w.text))) {
    const risky = rest.find((w) => !w.text.startsWith("-") && (w.dynamic || RISKY_CONFIG.test(w.text)));
    if (risky) return `git config ${risky.text} isn't allowed`;
  }
  // Commands that run other commands: rebase -x, submodule foreach, bisect run.
  if (name === "rebase" || name === "submodule" || name === "bisect") {
    for (const w of rest) {
      if (/\s/.test(w.text)) {
        const reason = await checkShell(w.text, dir, guard, probe, depth + 1);
        if (reason) return reason;
      }
    }
  }

  // Where it runs: the worker's own directory, another checkout of the same repository, or another repository.
  // Other workers' worktrees live in the repository's .git folder, inside a main-checkout worker's root.
  const own = dir !== null && within(dir, guard.root) && !inGitDir(dir, dir, guard.root);
  if (!own && (dir === null || (await probe.sameRepo(dir)))) {
    if (readOnly(name, rest)) return name === "fetch" ? checkRefspecs(rest, await baseOf(guard, probe)) : null;
    return `git ${name} outside ${guard.worktree ? "your worktree" : "the project's checkout"} isn't allowed${dir === null ? " (the app couldn't tell where it runs)" : ""}`;
  }
  if (!own) return null;

  if (!guard.worktree) {
    const reason = checkHeadIsBase(name, rest);
    if (reason) return reason;
  }
  const base = await baseOf(guard, probe);
  return base ? checkBaseByName(name, rest, base) : null;
}

/** Commands that are safe in another checkout of the repository: they don't touch its branch, index or files. */
function readOnly(name: string, rest: Word[]): boolean {
  if (READ_ONLY.has(name) || name === "fetch") return true;
  const first = rest.find((w) => !w.text.startsWith("-"))?.text;
  const flags = rest.filter((w) => w.text.startsWith("-")).map((w) => w.text);
  switch (name) {
    case "branch":
      return !rest.some((w) => !w.text.startsWith("-")) && !flags.some((f) => BRANCH_CHANGES.test(f));
    case "worktree":
      return first === "list";
    case "stash":
      return first === "list" || first === "show";
    case "remote":
      return first === undefined || first === "show" || first === "get-url";
    case "reflog":
      return first === undefined || first === "show";
    case "tag":
      return first === undefined || flags.some((f) => f === "-l" || f === "--list");
    case "config":
      return flags.some((f) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(f)) || first === "get" || first === "list";
    default:
      return false;
  }
}

function checkPush(rest: Word[], guard: GitGuard): string | null {
  if (!guard.allowPush) return "workers can't push";
  for (const { text, dynamic } of rest) {
    if (dynamic) return "the push has an argument the app can't read";
    if (/^--(force|force-with-lease|force-if-includes|mirror|delete|prune|all|branches|receive-pack|exec)\b/.test(text)) return `force pushes and ${text} aren't allowed`;
    if (/^-[a-zA-Z]*[fd]/.test(text) && !text.startsWith("--")) return "force pushes and deleting remote branches aren't allowed";
    if (text.startsWith("+") || text.startsWith(":")) return `the refspec ${text} forces or deletes a remote branch`;
  }
  return null;
}

/** For a worker in the main checkout: HEAD is the base branch, so nothing may move it backwards or rewrite it. */
function checkHeadIsBase(name: string, rest: Word[]): string | null {
  const texts = rest.map((w) => w.text);
  const beforeDashes = texts.includes("--") ? rest.slice(0, texts.indexOf("--")) : rest;
  switch (name) {
    case "reset": {
      // Only unstaging is allowed: `git reset`, `git reset -- <paths>`, `git reset HEAD <paths>`.
      const positionals = beforeDashes.filter((w) => !w.text.startsWith("-"));
      if (beforeDashes.some((w) => /^--(soft|hard|keep|merge)$/.test(w.text))) return "git reset --soft/--hard/--keep/--merge on the checked-out branch isn't allowed";
      if (positionals.length && !(positionals[0]!.text === "HEAD" || positionals[0]!.text === "@")) {
        return "git reset to another commit would rewrite the checked-out branch (to unstage files, use git restore --staged)";
      }
      return null;
    }
    case "rebase":
      return texts.some((t) => t === "--abort" || t === "--quit") ? null : "git rebase would rewrite the checked-out branch";
    case "commit":
      return texts.some((t) => t === "--amend") ? "git commit --amend would rewrite the checked-out branch; make a new commit" : null;
    case "pull":
      return texts.some((t) => /^(-r|--rebase(=.*)?)$/.test(t) && t !== "--rebase=false") ? "git pull --rebase would rewrite the checked-out branch" : null;
    case "update-ref":
    case "symbolic-ref":
      return rest.some((w) => w.dynamic || w.text === "HEAD" || w.text === "@" || w.text === "--stdin") ? `git ${name} on HEAD isn't allowed` : null;
    default:
      return null;
  }
}

/** Branch flags that change a branch, rather than list them. */
const BRANCH_CHANGES = /^(-[a-zA-Z]*[fmMcCdDu]|--(force|move|copy|delete|set-upstream-to|unset-upstream|edit-description|track|no-track)\b)/;
/** Branch flags that take a value, which is a commit to filter by rather than a branch to change. */
const BRANCH_FILTERS = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort"]);
const REBASE_VALUES = new Set(["--onto", "-s", "--strategy", "-X", "--strategy-option", "-x", "--exec", "--whitespace", "-C", "--empty", "-S", "--gpg-sign"]);
/** Safe whatever branch they name: they read it, or bring its commits onto the current branch. */
const SAFE_WITH_BASE = new Set([...READ_ONLY, "add", "rm", "mv", "commit", "merge", "cherry-pick", "revert", "restore", "reset", "stash", "tag", "notes", "clean", "apply", "am", "archive", "bundle", "difftool", "mergetool", "bisect", "rerere", "gc", "prune", "repack", "maintenance", "commit-graph", "sparse-checkout", "submodule", "lfs", "config", "remote", "clone", "init", "reflog"]);

/** Refuses commands that would move, rename, delete or check out the base branch. */
function checkBaseByName(name: string, rest: Word[], base: string): string | null {
  const isBase = (w: Word) => w.dynamic || refersTo(w.text, base);
  const texts = rest.map((w) => w.text);
  const touched = `it would change ${base}, the branch the app lands work on`;
  switch (name) {
    case "fetch":
    case "pull":
      return checkRefspecs(rest, base);
    case "rebase": {
      // `git rebase <upstream> <branch>` checks out <branch> first; `--root <branch>` too.
      const positionals = positionalsOf(rest, REBASE_VALUES);
      const branches = texts.includes("--root") ? positionals : positionals.slice(1);
      return branches.some(isBase) ? touched : null;
    }
    case "checkout": {
      const dashes = texts.indexOf("--");
      const before = dashes < 0 ? rest : rest.slice(0, dashes);
      if (!before.some(isBase)) return null;
      // `git checkout <base> -- <paths>` only copies files.
      if (dashes >= 0 && !before.some((w) => /^(-[a-zA-Z]*[bB]|--orphan|--detach)/.test(w.text))) return null;
      return `checking out ${base} isn't allowed: ${touched}`;
    }
    case "switch":
      return rest.some(isBase) ? `switching to ${base} isn't allowed: ${touched}` : null;
    case "branch": {
      if (rest.some((w) => BRANCH_CHANGES.test(w.text))) return rest.some(isBase) ? touched : null;
      const positionals = positionalsOf(rest, BRANCH_FILTERS);
      return positionals[0] && isBase(positionals[0]) && !texts.some((t) => t === "-l" || t === "--list") ? touched : null;
    }
    case "update-ref":
    case "symbolic-ref":
    case "worktree":
    case "replace":
      return texts.includes("--stdin") || rest.some(isBase) ? touched : null;
    case "push":
      return null;
    default:
      return SAFE_WITH_BASE.has(name) || !rest.some(isBase) ? null : touched;
  }
}

/** Refuses fetches that write into the base branch, as in `git fetch origin main:main`. */
function checkRefspecs(rest: Word[], base: string | null): string | null {
  for (const w of rest) {
    if (!w.text.includes(":") || w.text.includes("://") || /^[^/]*@/.test(w.text)) continue;
    const dst = w.text.slice(w.text.lastIndexOf(":") + 1);
    if (w.dynamic || (base && refersTo(dst, base))) return `the refspec ${w.text} would change ${base ?? "a local branch"}`;
  }
  return null;
}

function positionalsOf(rest: Word[], valueOptions: Set<string>): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!.text;
    if (t === "--") return [...out, ...rest.slice(i + 1)];
    if (valueOptions.has(t)) i++;
    else if (!t.startsWith("-")) out.push(rest[i]!);
  }
  return out;
}

/** Whether a ref names `branch`: main, refs/heads/main, heads/main, +main, main~1, main@{1}. */
export function refersTo(ref: string, branch: string): boolean {
  const name = ref.replace(/^\+/, "").replace(/[~^@:].*$/, "");
  return name === branch || name === `refs/heads/${branch}` || name === `heads/${branch}`;
}

async function baseOf(guard: GitGuard, probe: GuardProbe): Promise<string | null> {
  return guard.base ?? (await probe.currentBranch(guard.root));
}

// ---------------------------------------------------------------------------------------------
// gh

const GH_COMMANDS = new Set([
  "auth", "browse", "codespace", "gist", "issue", "org", "pr", "project", "release", "repo", "cache", "run", "workflow", "label",
  "ruleset", "secret", "variable", "ssh-key", "gpg-key", "status", "search", "api", "alias", "attestation", "completion", "config",
  "extension", "ext", "help", "version", "copilot", "preview", "agent-task", "discussion",
]);
const GH_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

function checkGh(args: Word[]): string | null {
  const positionals = positionalsOf(args, GH_VALUE_OPTIONS).slice(0, 2);
  const [group, action] = positionals;
  if (!group) return null;
  if (group.dynamic || action?.dynamic) return "the gh command is a variable, so it couldn't be checked";
  const texts = args.map((w) => w.text);
  const cmd = `gh ${group.text}${action ? ` ${action.text}` : ""}`;
  if (!GH_COMMANDS.has(group.text)) return `"gh ${group.text}" isn't a gh command the app knows (it could be an alias or extension), so it's refused`;
  switch (group.text) {
    case "pr":
      return ["merge", "create", "update-branch"].includes(action?.text ?? "") ? `${cmd} pushes or merges` : null;
    case "repo":
      return action?.text === "sync" || (action?.text === "create" && texts.some((t) => t === "--push")) ? `${cmd} pushes` : null;
    case "release":
      return action?.text === "create" ? `${cmd} can push a tag` : null;
    case "alias":
      return action?.text === "set" || action?.text === "import" ? `${cmd} could hide a push` : null;
    case "extension":
    case "ext":
      return action?.text === "exec" ? `${cmd} runs code the app can't check` : null;
    case "api": {
      const methodAt = texts.findIndex((t) => t === "-X" || t === "--method" || t.startsWith("--method=") || (t.startsWith("-X") && t.length > 2));
      if (methodAt >= 0) {
        const t = texts[methodAt]!;
        const method = t === "-X" || t === "--method" ? args[methodAt + 1] : { text: t.replace(/^(--method=|-X)/, ""), dynamic: args[methodAt]!.dynamic };
        if (!method || method.dynamic || method.text.toUpperCase() !== "GET") return `${cmd} with a method other than GET can change the repository`;
        return null;
      }
      return texts.some((t) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(t) || /^-[fF].+/.test(t)) ? `${cmd} with fields sends a POST, which can change the repository` : null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Paths

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** The nearest directory at or above `p` that exists. */
function nearestExisting(p: string): string {
  let at = p;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

/** `p` with symlinks resolved as far as the path exists (macOS's /tmp is /private/tmp, say). */
function canonical(p: string): string {
  const existing = nearestExisting(p);
  try {
    return join(realpathSync(existing), relative(existing, p));
  } catch {
    return p;
  }
}

function within(p: string, root: string): boolean {
  const inside = (a: string, b: string) => {
    const rel = relative(b, a);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  return inside(p, root) || inside(canonical(p), canonical(root));
}

/** Whether a word written to (or changed by a command) may be inside a .git folder. */
function writesGit(w: Word, dir: string | null, root: string): boolean {
  if (w.dynamic || (!dir && !isAbsolute(expandHome(w.text)))) return /(^|\/)\.git(\/|$)|refs\//.test(w.text) || (w.dynamic && /\.git\b/.test(w.text));
  return inGitDir(w.text, dir ?? root, root);
}

/** Whether the path is inside a .git folder (or is the .git file of a worktree). The worker's own directory may live inside one. */
export function inGitDir(p: string, cwd: string, root: string): boolean {
  const abs = canonical(resolve(cwd, expandHome(p)));
  const r = canonical(root);
  const rel = relative(r, abs);
  const parts = (rel.startsWith("..") || isAbsolute(rel) ? abs : rel).split(sep);
  return parts.includes(".git");
}

// ---------------------------------------------------------------------------------------------
// Asking git

function run(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: 10_000 }, (err, stdout) => done(err ? null : String(stdout).trim()));
  });
}

/** The real probe: asks git. The root's repository is looked up once. */
export function gitProbe(root: string): GuardProbe {
  const commonDir = (dir: string) => run(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((d) => (d ? canonical(d) : null));
  let rootDir: Promise<string | null> | null = null;
  return {
    async sameRepo(dir) {
      rootDir ??= commonDir(root);
      // A directory that doesn't exist yet belongs to the repository around it.
      const [a, b] = await Promise.all([rootDir, commonDir(nearestExisting(dir))]);
      // If the root's repository can't be read, assume the worst.
      return a === null || a === b;
    },
    currentBranch: (dir) => run(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
  };
}

/**
 * Environment for a worker that mustn't push: every push URL is rewritten to a transport that
 * doesn't exist, so even a push from a script fails. Fetches are unaffected, and so is the app's own
 * landing, which runs git with the app's environment.
 */
export function blockPushEnv(env: Record<string, string | undefined>): Record<string, string> {
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "url.kban-push-blocked::.pushInsteadOf", [`GIT_CONFIG_VALUE_${n}`]: "" };
}
