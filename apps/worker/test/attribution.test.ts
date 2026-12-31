import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { ActivityEntry } from "@kban/shared/activity";
import { FakeProject, installRuntime, type Room } from "./fake-room";

installRuntime();
const roomModule = "../src/project-room.ts";
const { ProjectRoom } = (await import(roomModule)) as { ProjectRoom: new (ctx: unknown, env: unknown) => Room };

async function project() {
  const p = new FakeProject(ProjectRoom);
  p.evict();
  await p.ops([
    { type: "init", title: "Board", columns: ["Todo", "In progress", "Done"] },
    { type: "addCard", column: "Todo", card: { title: "First" } },
  ]);
  return p;
}

test("three CLI sessions share one checkout without inheriting the assignee's identity", async () => {
  const p = await project();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => p.room.fetch(req) });
  const cwd = mkdtempSync(join(tmpdir(), "kban-agents-"));
  const cli = async (env: Record<string, string>, ...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), ...args], {
      cwd,
      env: { USER: userInfo().username, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(err);
    return out;
  };
  try {
    const project = server.url.origin + "/p/demo/" + p.id;
    const config = join(cwd, ".kban");
    const original = JSON.stringify({ project, agent: "claude" });
    await Bun.write(config, original);
    await cli({ CLAUDECODE: "1" }, "start", "1");
    await cli({ CODEX_THREAD_ID: "thread" }, "log", "1", "Testing");
    await cli({ GEMINI_CLI: "1" }, "done", "1", "Tests passed");
    const card = (await p.get("export")).body.project.columns[2].cards[0];
    expect(card.assignee).toBe("claude");
    expect(card.comments.map((c: { author: string }) => c.author)).toEqual(["codex", "gemini"]);
    const entries: ActivityEntry[] = (await p.get("activity")).body.entries;
    expect(entries.slice(0, 5).map((e) => [e.kind, e.user, e.agentName])).toEqual([
      ["card.moved", "agent", "gemini"],
      ["card.commented", "agent", "gemini"],
      ["card.commented", "agent", "codex"],
      ["card.moved", "agent", "claude"],
      ["card.claimed", "agent", "claude"],
    ]);
    expect(await cli({}, "activity")).toContain("gemini  #1 First: In progress → Done");
    expect(await cli({ CODEX_THREAD_ID: "thread", KBAN_AGENT: "custom" }, "whoami", "--as", "other")).toStartWith("other on ");
    expect(await cli({ GEMINI_CLI: "1", KBAN_AGENT: "custom" }, "whoami")).toStartWith("custom on ");
    expect(await cli({ CLAUDECODE: "1", KANBAN_AGENT: "legacy" }, "whoami")).toStartWith("legacy on ");
    expect(await cli({}, "whoami")).toStartWith("claude on ");
    expect(await Bun.file(config).text()).toBe(original);
    await Bun.write(config, JSON.stringify({ project }));
    expect(await cli({}, "whoami")).toStartWith(userInfo().username + " on ");
  } finally {
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("desktop and HTTP edits merge only for the same actor and survive reload", async () => {
  const p = await project();
  const ws = await p.connect();
  const id = ws.of("init")[0]!.doc.columns[0]!.cardIds[0]!;
  const edit = (title: string) => ({ type: "updateCard", id, patch: { title } } as const);
  await p.send(ws, { t: "op", opId: "a", op: edit("Two"), agentName: "codex" });
  expect(ws.of("activity").at(-1)!.entries[0]).toMatchObject({ user: "agent", agentName: "codex" });
  await p.ops({ agentName: "claude", ops: [edit("Three"), edit("Four")] });
  await p.send(ws, { t: "op", opId: "b", op: edit("Five") });
  p.evict();
  const entries: ActivityEntry[] = (await p.get("activity")).body.entries;
  expect(entries.slice(0, 3)).toMatchObject([
    { user: "user", changes: { title: ["Four", "Five"] } },
    { user: "agent", agentName: "claude", changes: { title: ["Two", "Four"] } },
    { user: "agent", agentName: "codex", changes: { title: ["First", "Two"] } },
  ]);
  expect(entries[0]?.agentName).toBeUndefined();
});
