import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildProcesses } from "../src/main/agents/processes";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "kban-proc-"));
  dirs.push(dir);
  return dir;
}

const options = (cwd: string, timeoutMs = 10_000) => ({ cwd, timeoutMs, maxBuffer: 1024 * 1024 });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return check();
}

/** A shell that starts a grandchild (`sleep`), writes its pid to `pidfile` and waits for it. */
const withGrandchild = ["-c", "sleep 30 & echo $! > pidfile; wait"];

async function grandchildPid(dir: string): Promise<number> {
  await until(() => existsSync(join(dir, "pidfile")) && readFileSync(join(dir, "pidfile"), "utf8").trim() !== "");
  return Number(readFileSync(join(dir, "pidfile"), "utf8").trim());
}

test("runs a command and reports its output and exit status", async () => {
  const dir = tempDir();
  const processes = new ChildProcesses();
  expect(await processes.run("/bin/sh", ["-c", "echo out; echo err >&2"], options(dir))).toEqual({ ok: true, stdout: "out", stderr: "err" });
  expect(await processes.run("/bin/sh", ["-c", "exit 3"], options(dir))).toMatchObject({ ok: false });
  expect(await processes.run("/no/such/command", [], options(dir))).toMatchObject({ ok: false });
  expect(processes.count).toBe(0);
});

test("a timeout stops the command and what it started", async () => {
  const dir = tempDir();
  const processes = new ChildProcesses();
  const run = processes.run("/bin/sh", withGrandchild, options(dir, 500));
  const pid = await grandchildPid(dir);
  expect(alive(pid)).toBe(true);
  expect(await run).toMatchObject({ ok: false, stderr: expect.stringContaining("Timed out") });
  expect(await until(() => !alive(pid))).toBe(true);
});

test("stopAll stops every running command with its process group, and refuses new ones", async () => {
  const dir = tempDir();
  const processes = new ChildProcesses();
  const run = processes.run("/bin/sh", withGrandchild, options(dir));
  const pid = await grandchildPid(dir);
  expect(processes.count).toBe(1);

  await processes.stopAll();
  expect(await run).toMatchObject({ ok: false });
  expect(processes.count).toBe(0);
  expect(await until(() => !alive(pid))).toBe(true);
  expect(processes.stopped).toBe(true);
  expect(await processes.run("/bin/sh", ["-c", "echo hi"], options(dir))).toMatchObject({ ok: false, stderr: "The app is quitting." });
});
