import { spawn, type ChildProcess } from "node:child_process";

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  maxBuffer: number;
}

/**
 * Child processes the app starts for landing work (git, the project's tests), so they can all be
 * stopped when the app quits. Each runs in its own process group, so stopping one also stops what it
 * started (`sh -c "bun test"` and the test runner under it).
 */
export class ChildProcesses {
  private running = new Set<ChildProcess>();
  private stopping = false;

  /** True once `stopAll` was called: nothing new starts after that. */
  get stopped(): boolean {
    return this.stopping;
  }

  get count(): number {
    return this.running.size;
  }

  /** Runs `file` with `args`. Never throws; `ok` is false on a non-zero exit, a timeout or once stopped. */
  run(file: string, args: string[], options: RunOptions): Promise<RunResult> {
    if (this.stopping) return Promise.resolve({ ok: false, stdout: "", stderr: "The app is quitting." });
    return new Promise((done) => {
      let child: ChildProcess;
      try {
        child = spawn(file, args, { cwd: options.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        return done({ ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      }
      this.running.add(child);
      const out: Buffer[] = [];
      const errs: Buffer[] = [];
      let size = 0;
      let failure = "";
      const fail = (why: string) => {
        if (failure) return;
        failure = why;
        killGroup(child, "SIGTERM");
        setTimeout(() => killGroup(child, "SIGKILL"), 5_000).unref();
      };
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxBuffer) return fail("Output too long.");
        into.push(chunk);
      };
      child.stdout!.on("data", collect(out));
      child.stderr!.on("data", collect(errs));
      const timer = setTimeout(() => fail(`Timed out after ${Math.round(options.timeoutMs / 1000)}s.`), options.timeoutMs);
      let finished = false;
      const finish = (ok: boolean, extra = "") => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.running.delete(child);
        const stderr = [Buffer.concat(errs).toString().trim(), failure, extra].filter(Boolean).join("\n");
        done({ ok: ok && !failure, stdout: Buffer.concat(out).toString().trim(), stderr });
      };
      child.on("error", (err) => finish(false, err.message));
      child.on("close", (code) => finish(code === 0 && !this.stopping));
    });
  }

  /**
   * Stops every process (and its process group) and refuses new ones. Asks them to stop first (git
   * then removes its lock files), and kills what's left after `graceMs`. Resolves once they've exited.
   */
  stopAll(graceMs = 2_000): Promise<void> {
    this.stopping = true;
    const children = [...this.running];
    if (!children.length) return Promise.resolve();
    for (const child of children) killGroup(child, "SIGTERM");
    return new Promise((done) => {
      const timer = setTimeout(() => {
        for (const child of this.running) killGroup(child, "SIGKILL");
        done();
      }, graceMs);
      const check = () => {
        if (this.running.size) return;
        clearTimeout(timer);
        done();
      };
      for (const child of children) child.once("close", () => queueMicrotask(check));
      check();
    });
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return;
  try {
    // A negative pid is the process group the child leads (it was started detached).
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** The app's landing processes. `index.ts` stops them on quit. */
export const children = new ChildProcesses();
