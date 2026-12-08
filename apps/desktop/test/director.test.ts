import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyOp, emptyDoc } from "@kban/shared/reducer";
import type { Doc, Op } from "@kban/shared/types";
import { migrate } from "../src/main/db";
import { AgentRuntime, type QueryFn } from "../src/main/agents/runtime";
import { SessionStore } from "../src/main/agents/store";
import { CardWorkers } from "../src/main/agents/workers";
import { Supervisor } from "../src/main/agents/supervisor";
import { autoApproved } from "./auto-approve";
import { Director, DIRECTOR_PROJECT_ID, DIRECTOR_RULES, DIRECTOR_TOOL_NAMES, type DirectorToolHandlers } from "../src/main/agents/director";
import { DEFAULT_PROJECT_SETTINGS } from "../src/main/settings";

const settle = () => new Promise((r) => setTimeout(r, 5));

function setup(settings = DEFAULT_PROJECT_SETTINGS) {
  let doc: Doc = applyOp(
    emptyDoc(),
    { type: "init", title: "Web app", description: "", columns: [{ id: "todo", name: "Todo" }, { id: "doing", name: "In progress" }, { id: "done", name: "Done" }] },
    0,
  );
  doc = applyOp(doc, { type: "addCard", columnId: "todo", card: { id: "c1", title: "Fix login", description: "" } } as Op, 0);
  let online = true;
  const board = {
    doc: () => doc,
    online: () => online,
    dispatch: (_: string, op: Op) => {
      doc = applyOp(doc, op, Date.now());
    },
  };
  const projects = [
    { id: "p1", origin: "https://kban.test", title: "Web app", repoPath: "/web", hasKey: false, url: "" },
    { id: "p2", origin: "https://kban.test", title: "Mobile app", repoPath: "/mobile", hasKey: false, url: "" },
  ];
  const db = new Database(":memory:");
  migrate(db);
  const sessions = new SessionStore(db);
  const calls: { options: Options; messages: string[] }[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const call = { options: options!, messages: [] as string[] };
    calls.push(call);
    async function* run(): AsyncGenerator<SDKMessage, void> {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        call.messages.push(m.message.content as string);
        yield { type: "result", subtype: "success", total_cost_usd: 0, is_error: false } as unknown as SDKMessage;
      }
    }
    return Object.assign(run(), { interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, close: () => {} }) as unknown as Query;
  };
  const runtime = new AgentRuntime({ query, store: sessions, claudeExecutable: () => "/usr/local/bin/claude", clientApp: "test" });
  const common = {
    runtime,
    sessions,
    board,
    project: (id: string) => projects.find((p) => p.id === id) ?? null,
    settings: () => settings,
    agentName: "claude",
  };
  const workers = new CardWorkers({ ...common, person: "", machine: "", mcpServer: () => ({}) as never });
  const supervisor = new Supervisor({ ...common, workers, hasKey: () => true, mcpServer: () => ({}) as never });
  let tools: DirectorToolHandlers | undefined;
  const director = new Director({
    runtime,
    supervisor,
    board,
    projects: () => projects,
    overview: () => null,
    settings: () => DEFAULT_PROJECT_SETTINGS,
    cwd: "/app-data",
    mcpServer: (h) => {
      tools = h;
      return { type: "sdk", name: "kban_director", instance: {} } as never;
    },
  });
  return { director, supervisor, runtime, sessions, calls, tools: () => tools!, doc: () => doc, setOnline: (v: boolean) => (online = v) };
}

test("the Director runs outside any project, with only its own tools", async () => {
  const { director, calls } = setup();
  const session = director.start({ prompt: "How are things?" });
  await settle();
  expect(session).toMatchObject({ projectId: DIRECTOR_PROJECT_ID, role: "director", cwd: "/app-data" });
  expect(calls[0]!.options.tools).toEqual([]);
  expect(await autoApproved(calls[0]!.options, [...DIRECTOR_TOOL_NAMES, "Bash"])).toEqual(DIRECTOR_TOOL_NAMES);
  expect(Object.keys(calls[0]!.options.mcpServers!)).toEqual(["kban_director"]);
  expect(DIRECTOR_RULES).toContain("A card's description holds only the task's requirements.");
});

test("card tools find projects by title and cards by number", async () => {
  const { director, tools, doc } = setup();
  director.start({ prompt: "hi" });
  expect(await tools().card_create({ project: "web", title: "Add export", priority: "high", column: "progress" })).toBe(
    "Added #2 Add export to In progress on Web app.",
  );
  expect(Object.values(doc().cards).find((c) => c.number === 2)).toMatchObject({ priority: "high", title: "Add export" });
  expect(await tools().card_update({ project: "Web app", card: 1, size: "s", priority: "bogus" })).toBe("Updated #1 on Web app.");
  expect(doc().cards.c1!.size).toBe("s");
  // An unknown priority is ignored, not written.
  expect(doc().cards.c1!.priority).toBeUndefined();
  expect(await tools().card_move({ project: "Web app", card: 1, column: "Done" })).toBe("Moved #1 to Done.");
  expect(await tools().card_move({ project: "Web app", card: 7, column: "Done" })).toContain("no card #7");
  expect(await tools().card_create({ project: "app", title: "x" })).toContain('no project "app"');
});

test("talks to supervisors, and plays and pauses projects", async () => {
  const { director, supervisor, tools, calls } = setup();
  director.start({ prompt: "hi" });
  expect(await tools().message_supervisor({ project: "Web app", text: "Do #1 first" })).toContain("isn't running");
  expect(await tools().resume_project({ project: "Web app" })).toContain("working through the board");
  expect(supervisor.state("p1").status).toBe("running");
  expect(await tools().message_supervisor({ project: "Web app", text: "Do #1 first" })).toBe("Sent to Web app's supervisor.");
  await settle();
  const supervisorCall = calls.find((c) => c.options.cwd === "/web")!;
  expect(supervisorCall.messages).toContain("From the director: Do #1 first");
  expect(await tools().pause_project({ project: "Web app" })).toContain("Paused Web app");
  expect(supervisor.state("p1").status).toBe("paused");
});

test("a message to a supervisor over the project's daily limit is refused, and the project pauses", async () => {
  const { director, supervisor, sessions, tools, calls } = setup({ ...DEFAULT_PROJECT_SETTINGS, dailyBudgetUsd: 1 });
  director.start({ prompt: "hi" });
  expect(await tools().resume_project({ project: "Web app" })).toContain("working through the board");
  await settle();
  sessions.addSpend(supervisor.state("p1").sessionId!, 1);
  expect(await tools().message_supervisor({ project: "Web app", text: "Do #1 first" })).toContain("Couldn't message Web app's supervisor: This project has spent its $1 for today");
  await settle();
  expect(calls.find((c) => c.options.cwd === "/web")!.messages).not.toContain("From the director: Do #1 first");
  expect(supervisor.state("p1")).toMatchObject({ status: "paused", reason: expect.stringContaining("for today") });
});

test("an offline board says so instead of changing anything", async () => {
  const { director, tools, setOnline } = setup();
  director.start({ prompt: "hi" });
  setOnline(false);
  expect(await tools().card_create({ project: "Web app", title: "x" })).toContain("offline");
  expect(await tools().project_status({ project: "Web app" })).toContain("offline");
});
