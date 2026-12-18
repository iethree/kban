import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellEnv, shellLaunch, SHELL_INIT_FILES, Terminals } from "../src/main/terminal";
import { writeShellInit } from "../src/main/terminal-ipc";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kban-terminal-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("zsh and bash start through the startup files, which end in the project; other shells just start there", () => {
  expect(shellLaunch("/bin/zsh", "/repo", "/init", {})).toEqual({
    args: ["-l"],
    env: { ZDOTDIR: "/init/zsh", KBAN_ZDOTDIR: "/init/zsh", KBAN_TERMINAL_CWD: "/repo", KBAN_ZDOTDIR_UNSET: "1" },
  });
  expect(shellLaunch("/bin/zsh", "/repo", "/init", { ZDOTDIR: "/me/.config/zsh" }).env).toMatchObject({ KBAN_USER_ZDOTDIR: "/me/.config/zsh" });
  expect(shellLaunch("/opt/homebrew/bin/bash", "/repo", "/init", {})).toEqual({ args: ["--rcfile", "/init/bash/rc", "-i"], env: { KBAN_TERMINAL_CWD: "/repo" } });
  expect(shellLaunch("/opt/homebrew/bin/fish", "/repo", null, {}).args).toEqual(["-l", "-C", expect.stringContaining("builtin cd $KBAN_TERMINAL_CWD")]);
  expect(shellLaunch("/bin/zsh", "/repo", null, {})).toEqual({ args: ["-l"], env: {} });
  expect(shellLaunch("/bin/sh", "/repo", "/init", {})).toEqual({ args: ["-l"], env: {} });
});

test("a terminal spawns its shell with the launch's arguments and environment", () => {
  const spawned: { args: string[]; env: Record<string, string> }[] = [];
  const terminals = new Terminals({
    spawn: (_file, args, options) => {
      spawned.push({ args, env: options.env });
      return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    },
    emit() {},
    shell: "/bin/zsh",
    env: { HOME: "/Users/me" },
    initDir: () => "/init",
  });
  terminals.create("p1", "/repo", { cols: 80, rows: 24 });
  expect(spawned[0]!.args).toEqual(["-l"]);
  expect(spawned[0]!.env).toMatchObject({ HOME: "/Users/me", ZDOTDIR: "/init/zsh", KBAN_TERMINAL_CWD: "/repo", TERM: "xterm-256color" });
});

test("the startup files are written, and written again when they're changed or missing", () => {
  const dir = join(root, "init-write");
  expect(writeShellInit(dir)).toBe(dir);
  for (const [name, content] of Object.entries(SHELL_INIT_FILES)) expect(readFileSync(join(dir, name), "utf8")).toBe(content);
  writeFileSync(join(dir, "zsh/.zshrc"), "stale");
  rmSync(join(dir, "bash"), { recursive: true });
  writeShellInit(dir);
  expect(readFileSync(join(dir, "zsh/.zshrc"), "utf8")).toBe(SHELL_INIT_FILES["zsh/.zshrc"]!);
  expect(readFileSync(join(dir, "bash/rc"), "utf8")).toBe(SHELL_INIT_FILES["bash/rc"]!);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  expect(writeShellInit(join(dir, "zsh/.zshrc", "nope"))).toBeNull();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

/** Runs `shell` as the terminal would (with -i, since there's no pseudo-terminal here) and returns what `script` prints. */
async function run(shell: string, home: string, cwd: string, script: string, env: Record<string, string> = {}) {
  const initDir = writeShellInit(join(root, "init"));
  const base = { PATH: process.env.PATH, HOME: home, ...env };
  const launch = shellLaunch(shell, cwd, initDir, base);
  const args = shell.endsWith("zsh") ? [...launch.args, "-i"] : launch.args;
  const proc = Bun.spawn([shell, ...args], { cwd, env: { ...shellEnv(base), ...launch.env }, stdin: new Blob([`${script}\nexit\n`]), stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

const which = (name: string) => Bun.which(name, { PATH: "/bin:/usr/bin:/usr/local/bin:/opt/homebrew/bin" });
const zsh = which("zsh");
const bash = which("bash");

function home(name: string, files: Record<string, string>) {
  const dir = join(root, name);
  const repo = join(root, `${name}-repo`);
  mkdirSync(repo, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return { home: dir, repo };
}

test.skipIf(!zsh)("zsh ends up in the project even when the user's .zshrc changes directory, with their setup intact", async () => {
  const { home: h, repo } = home("zsh-home", {
    ".zshenv": "export FROM_ZSHENV=1\n",
    ".zprofile": "export FROM_ZPROFILE=1\ncd /\n",
    ".zshrc": 'export FROM_ZSHRC=1\ncd "$HOME"\n',
    ".zlogin": "export FROM_ZLOGIN=1\n",
  });
  const out = await run(zsh!, h, repo, 'print -r -- "pwd=$PWD"; print -r -- "zdotdir=${ZDOTDIR-unset}"; print -r -- "from=$FROM_ZSHENV$FROM_ZPROFILE$FROM_ZSHRC$FROM_ZLOGIN"; print -r -- "kban=${(k)parameters[(I)KBAN_*]}"');
  expect(out).toContain(`pwd=${repo}\n`);
  expect(out).toContain("zdotdir=unset\n");
  expect(out).toContain("from=1111\n");
  expect(out).toContain("kban=\n");
});

test.skipIf(!zsh)("zsh keeps a ZDOTDIR the user's .zshenv sets, and reads their other files from it", async () => {
  const { home: h, repo } = home("zsh-zdotdir", {
    ".zshenv": 'ZDOTDIR="$HOME/.config/zsh"\n',
    ".config/zsh/.zshrc": "export FROM_ZSHRC=1\ncd /\n",
  });
  const out = await run(zsh!, h, repo, 'print -r -- "pwd=$PWD"; print -r -- "zdotdir=$ZDOTDIR"; print -r -- "from=$FROM_ZSHRC"');
  expect(out).toContain(`pwd=${repo}\n`);
  expect(out).toContain(`zdotdir=${h}/.config/zsh\n`);
  expect(out).toContain("from=1\n");
});

test.skipIf(!bash)("bash ends up in the project even when the user's profile changes directory", async () => {
  const { home: h, repo } = home("bash-home", { ".bash_profile": 'export FROM_PROFILE=1\ncd "$HOME"\n' });
  const out = await run(bash!, h, repo, 'echo "pwd=$PWD"; echo "from=$FROM_PROFILE"; echo "kban=${KBAN_TERMINAL_CWD-unset}"');
  expect(out).toContain(`pwd=${repo}\n`);
  expect(out).toContain("from=1\n");
  expect(out).toContain("kban=unset\n");
});
