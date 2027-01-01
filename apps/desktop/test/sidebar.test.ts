import { expect, test } from "bun:test";
import type { AgentStatus, DesktopProject } from "../src/ipc/contract";
import { agentStatus } from "../src/ipc/status";
import type { SessionRecord } from "../src/main/agents/store";
import {
  filterProjects,
  groupProjects,
  lastActivity,
  loadFolders,
  loadOrder,
  loadSeen,
  loadSort,
  monogram,
  moveProject,
  moveToFolder,
  pickProject,
  projectActivity,
  saveFolders,
  saveOrder,
  saveSort,
  shiftProject,
  sortProjects,
  stepProject,
} from "../src/renderer/sidebar";

const project = (id: string, title: string, repoPath = `/repos/${id}`): DesktopProject => ({ id, title, repoPath, origin: "", hasKey: false, url: "" });

/** A worker's status; finished work is unseen unless the test says otherwise. */
const session = (s: Partial<AgentStatus> & { id?: string; updatedAt?: number }): AgentStatus => {
  const { id = "s1", updatedAt = 0, ...rest } = s;
  const state = rest.state ?? "running";
  return {
    sessionId: id,
    projectId: "p1",
    cardId: null,
    role: "worker",
    title: "Card",
    live: state !== "idle",
    unseen: state !== "running",
    needs: state === "needs-you" ? { approvals: [], question: null, askedAt: null, reason: null } : null,
    error: null,
    changedAt: updatedAt,
    ...rest,
    state,
  };
};

const memory = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), items };
};

test("each project's dot is its most urgent state: needs you, failed, running, then unseen", () => {
  const dots = projectActivity(
    [
      session({ id: "a", projectId: "p1", state: "running" }),
      session({ id: "b", projectId: "p2", state: "needs-you" }),
      session({ id: "b2", projectId: "p2", state: "running" }),
      session({ id: "c", projectId: "p3", state: "failed", updatedAt: 200 }),
      session({ id: "c2", projectId: "p3", state: "running" }),
      session({ id: "d", projectId: "p4", state: "idle", updatedAt: 200 }),
    ],
    {},
    0,
    null,
  );
  expect(Object.fromEntries(dots)).toEqual({ p1: "running", p2: "needs-you", p3: "failed", p4: "unseen" });
});

test("a session waiting for the user lights its project whatever its role, even the open project", () => {
  const sessions = [session({ id: "a", projectId: "p1", role: "chat", state: "needs-you" }), session({ id: "b", projectId: "p2", role: "supervisor", state: "needs-you" })];
  const dots = projectActivity(sessions, {}, 0, "p1");
  expect(dots.get("p1")).toBe("needs-you");
  expect(dots.get("p2")).toBe("needs-you");
});

test("failures and finished work the user has already opened stay dark", () => {
  const sessions = [session({ id: "a", projectId: "p1", state: "failed", updatedAt: 200, unseen: false }), session({ id: "b", projectId: "p2", state: "idle", updatedAt: 200, unseen: false })];
  expect(projectActivity(sessions, {}, 0, null).size).toBe(0);
});

test("work that finished after the user last opened the project gets a dot, until they open it", () => {
  const sessions = [session({ id: "a", projectId: "p1", state: "idle", updatedAt: 200 }), session({ id: "b", projectId: "p2", state: "idle", updatedAt: 200 })];
  const dots = projectActivity(sessions, { p1: 100, p2: 300 }, 0, null);
  expect(dots.get("p1")).toBe("unseen");
  expect(dots.has("p2")).toBe(false);
  // The open project is being looked at.
  expect(projectActivity(sessions, { p1: 100 }, 0, "p1").has("p1")).toBe(false);
});

test("a running worker outranks finished work", () => {
  const dots = projectActivity(
    [
      session({ id: "a", projectId: "p1", state: "idle", updatedAt: 200 }),
      session({ id: "b", projectId: "p1", state: "running" }),
      session({ id: "c", projectId: "p1", state: "idle", updatedAt: 300 }),
    ],
    {},
    0,
    null,
  );
  expect(dots.get("p1")).toBe("running");
});

test("any agent working lights its project, whatever its role", () => {
  for (const role of ["worker", "supervisor", "director", "chat"] as const) {
    const dots = projectActivity([session({ projectId: "p1", role, state: "running" })], {}, 0, null);
    expect([role, dots.get("p1")]).toEqual([role, "running"]);
  }
});

test("only a supervisor working still lights its project, even beside finished work", () => {
  const dots = projectActivity(
    [
      session({ id: "w", projectId: "p1", state: "idle", updatedAt: 200, unseen: false }),
      session({ id: "s", projectId: "p1", role: "supervisor", state: "running", unseen: false }),
    ],
    {},
    0,
    null,
  );
  expect(dots.get("p1")).toBe("running");
});

test("the open project shows its agents working", () => {
  const dots = projectActivity([session({ projectId: "p1", role: "supervisor", state: "running" })], { p1: 1_000 }, 0, "p1");
  expect(dots.get("p1")).toBe("running");
});

test("a working agent outranks unseen work, and needing the user or a failure outranks working", () => {
  const dots = projectActivity(
    [
      session({ id: "a", projectId: "p1", state: "idle", updatedAt: 200 }),
      session({ id: "b", projectId: "p1", role: "chat", state: "running" }),
      session({ id: "c", projectId: "p2", role: "supervisor", state: "running" }),
      session({ id: "d", projectId: "p2", state: "failed", updatedAt: 200 }),
      session({ id: "e", projectId: "p3", role: "supervisor", state: "running" }),
      session({ id: "f", projectId: "p3", role: "chat", state: "needs-you" }),
    ],
    {},
    0,
    null,
  );
  expect(Object.fromEntries(dots)).toEqual({ p1: "running", p2: "failed", p3: "needs-you" });
});

test("a session the store says is running but whose process is gone doesn't light its project", () => {
  // agentStatus reports it as idle (see ipc/status.ts); the dot follows the status, not the record.
  const dots = projectActivity([session({ projectId: "p1", role: "supervisor", state: "idle", live: false, unseen: false })], {}, 0, null);
  expect(dots.has("p1")).toBe(false);
});

test("a live supervisor's status, from the one status model, lights its project while its turn runs", () => {
  const record = (state: SessionRecord["state"]): SessionRecord => ({
    id: "sup",
    projectId: "p1",
    cardId: null,
    role: "supervisor",
    cwd: "/repos/p1",
    title: "Supervisor",
    state,
    costUsd: 0,
    error: null,
    forkedFrom: null,
    model: null,
    effort: null,
    provider: "claude",
    externalId: null,
    createdAt: 0,
    updatedAt: 100,
  });
  const dot = (state: SessionRecord["state"], live: boolean) =>
    projectActivity([agentStatus({ record: record(state), live, approvals: [], question: null, seenAt: null })], {}, 0, null).get("p1") ?? null;
  expect(dot("running", true)).toBe("running");
  expect(dot("needs-you", true)).toBe("needs-you");
  // Its turn over, or its process gone: dark, since the supervisor's turns are never unseen news.
  expect(dot("idle", true)).toBeNull();
  expect(dot("running", false)).toBeNull();
});

test("only workers' finished or failed work counts as news: chats and supervisors stay dark", () => {
  const dots = projectActivity(
    [
      session({ id: "a", projectId: "p1", role: "chat", state: "idle", updatedAt: 200 }),
      session({ id: "b", projectId: "p2", role: "chat", state: "failed", updatedAt: 200 }),
      session({ id: "c", projectId: "p3", role: "supervisor", state: "idle", updatedAt: 500 }),
    ],
    {},
    0,
    null,
  );
  expect(dots.size).toBe(0);
});

test("a project never seen counts as seen at `since`, so old work stays dark", () => {
  const sessions = [session({ state: "idle", updatedAt: 50 })];
  expect(projectActivity(sessions, {}, 100, null).has("p1")).toBe(false);
  expect(projectActivity(sessions, {}, 10, null).get("p1")).toBe("unseen");
});

test("projects sort by name, by recent activity, or in the user's order with new ones last", () => {
  const projects = [project("a", "web"), project("b", "API"), project("c", "docs 10"), project("d", "docs 9")];
  expect(sortProjects(projects, "name", [], new Map()).map((p) => p.id)).toEqual(["b", "d", "c", "a"]);
  expect(sortProjects(projects, "activity", [], new Map([["c", 5], ["a", 9]])).map((p) => p.id)).toEqual(["a", "c", "b", "d"]);
  expect(sortProjects(projects, "manual", ["c", "gone", "a"], new Map()).map((p) => p.id)).toEqual(["c", "a", "b", "d"]);
  expect(sortProjects(projects, "manual", [], new Map()).map((p) => p.id)).toEqual(["a", "b", "c", "d"]);
});

test("recent activity is each project's newest session change", () => {
  const activity = lastActivity([session({ id: "a", updatedAt: 5 }), session({ id: "b", updatedAt: 9 }), session({ id: "c", projectId: "p2", updatedAt: 1 })]);
  expect(activity).toEqual(new Map([["p1", 9], ["p2", 1]]));
});

test("the filter matches every word against the title and folder, ignoring case", () => {
  const projects = [project("a", "Kanban", "/Users/me/work/kanban"), project("b", "Website", "/Users/me/personal/site"), project("c", "Notes", "/Users/me/work/notes")];
  expect(filterProjects(projects, "").map((p) => p.id)).toEqual(["a", "b", "c"]);
  expect(filterProjects(projects, "WORK").map((p) => p.id)).toEqual(["a", "c"]);
  expect(filterProjects(projects, "work  no").map((p) => p.id)).toEqual(["c"]);
  expect(filterProjects(projects, "zzz")).toEqual([]);
});

test("dragging a project puts it before the one it's dropped on, or last", () => {
  expect(moveProject(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
  expect(moveProject(["a", "b", "c", "d"], "a", "c")).toEqual(["b", "a", "c", "d"]);
  expect(moveProject(["a", "b", "c", "d"], "a", null)).toEqual(["b", "c", "d", "a"]);
  expect(moveProject(["a", "b", "c"], "b", "b")).toEqual(["a", "b", "c"]);
});

test("Option-arrow moves a project past its neighbour on screen, even with others filtered out", () => {
  const ids = ["a", "b", "c", "d", "e"];
  expect(shiftProject(ids, ids, "c", -1)).toEqual(["a", "c", "b", "d", "e"]);
  expect(shiftProject(ids, ids, "c", 1)).toEqual(["a", "b", "d", "c", "e"]);
  expect(shiftProject(ids, ids, "a", -1)).toEqual(ids);
  expect(shiftProject(ids, ids, "e", 1)).toEqual(ids);
  // Only a, c and e are showing.
  expect(shiftProject(ids, ["a", "c", "e"], "e", -1)).toEqual(["a", "b", "e", "c", "d"]);
  expect(shiftProject(ids, ["a", "c", "e"], "a", 1)).toEqual(["b", "c", "a", "d", "e"]);
});

test("monograms take the first letter of the first two words", () => {
  expect(monogram("kban")).toBe("K");
  expect(monogram("Web docs site")).toBe("WD");
  expect(monogram("metabase-frontend")).toBe("MF");
  expect(monogram("  (beta) app")).toBe("BA");
  expect(monogram("")).toBe("?");
});

test("sidebar preferences round-trip through storage and ignore junk", () => {
  const storage = memory();
  expect(loadSort(storage)).toBe("manual");
  saveSort(storage, "name");
  saveOrder(storage, ["b", "a"]);
  expect(loadSort(storage)).toBe("name");
  expect(loadOrder(storage)).toEqual(["b", "a"]);
  storage.setItem("kban.projectSort", '"sideways"');
  storage.setItem("kban.projectOrder", "{not json");
  storage.setItem("kban.projectSeen", '{"p1": "yesterday"}');
  expect(loadSort(storage)).toBe("manual");
  expect(loadOrder(storage)).toEqual([]);
  expect(loadSeen(storage)).toEqual({});
});

test("the project shown stays; at startup the remembered one opens; otherwise the first", () => {
  const list = [project("a", "A"), project("b", "B")];
  expect(pickProject(list, "b", "a")).toBe("b");
  expect(pickProject(list, null, "b")).toBe("b");
  // The remembered project was removed since.
  expect(pickProject(list, null, "gone")).toBe("a");
  expect(pickProject(list, null, null)).toBe("a");
  // The project shown was removed: the first, not the one remembered from the last launch.
  expect(pickProject(list, "gone", "b")).toBe("a");
  expect(pickProject([], null, "b")).toBeNull();
});

test("Previous and Next Project go round the list; from the all-projects board, to its ends", () => {
  const ids = ["a", "b", "c"];
  expect(stepProject(ids, "a", 1)).toBe("b");
  expect(stepProject(ids, "c", 1)).toBe("a");
  expect(stepProject(ids, "a", -1)).toBe("c");
  expect(stepProject(ids, null, 1)).toBe("a");
  expect(stepProject(ids, null, -1)).toBe("c");
  expect(stepProject(ids, "gone", 1)).toBe("a");
  expect(stepProject([], "a", 1)).toBeNull();
});

test("project folders round-trip locally, keep the sidebar sort and move a project to only one folder", () => {
  const storage = memory();
  const projects = [project("a", "A"), project("b", "B"), project("c", "C")];
  expect(loadFolders(storage)).toEqual([]);
  const first = { id: "first", name: "Work", projectIds: ["c", "a"] };
  const second = { id: "second", name: "Personal", projectIds: [] };
  saveFolders(storage, [first, second]);
  const folders = loadFolders(storage);
  const grouped = (list: typeof folders) => groupProjects(projects, list).map((g) => g.projects.map((p) => p.id));
  expect(grouped(folders)).toEqual([["b"], ["a", "c"], []]);
  const moved = moveToFolder(folders, "a", second.id);
  expect(grouped(moved)).toEqual([["b"], ["c"], ["a"]]);
  expect(grouped(moveToFolder(moved, "c", null))).toEqual([["b", "c"], [], ["a"]]);
  expect(filterProjects(projects, "work C", first.name)).toEqual([projects[2]!]);
  storage.setItem("kban.projectFolders", "broken");
  expect(loadFolders(storage)).toEqual([]);
});
