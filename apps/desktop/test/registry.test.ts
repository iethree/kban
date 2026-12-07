import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toShortId } from "@kban/shared/ids";
import { migrate } from "../src/main/db";
import { addProject, ProjectRegistry, type Sealer } from "../src/main/registry";
import { ignoreLinkFile, readLinkFile } from "../src/main/repo-link";

// Keep the developer's own git config, such as a global ignore file, out of the tests.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const ORIGIN = "https://kban.test";
const KEY = "Abcdefgh12345678";

/** Reversible but not plain, so tests can tell a sealed key from the key itself. */
const sealer: Sealer = {
  seal: async (plain) => new TextEncoder().encode([...plain].reverse().join("")),
  open: async (sealed) => [...new TextDecoder().decode(sealed)].reverse().join(""),
};

let dirs: string[] = [];
let requests: { url: string; method: string; key: string | null; body?: unknown }[] = [];
/** A board on the fake server. Without keys it's open to everyone; with keys, `publicAccess` says what people without one may do. */
interface FakeBoard {
  title: string;
  keys: string[];
  publicAccess: "none" | "read";
}
let boards: Map<string, FakeBoard>;
const fakeBoard = (title: string, keys: string[] = [], publicAccess: FakeBoard["publicAccess"] = "none"): FakeBoard => ({ title, keys, publicAccess });
/** Keys the fake server made, in order. */
let made: string[];
const realFetch = globalThis.fetch;

beforeEach(() => {
  requests = [];
  boards = new Map();
  made = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const [, , , id, action = ""] = url.pathname.split("/") as string[];
    const method = init?.method ?? "GET";
    const key = new Headers(init?.headers).get("X-Kban-Key");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: input, method, key, body });
    if (action === "ops" && body.ops[0]?.type === "init") {
      boards.set(id!, fakeBoard(body.ops[0].title));
      return Response.json({ ok: true, version: 1, results: [] });
    }
    const board = boards.get(id!);
    if (!board) return new Response("Not found", { status: 404 });
    if (board.keys.length && !(key && board.keys.includes(key))) {
      const viewer = !key && board.publicAccess === "read";
      if (!viewer) return Response.json({ error: "Key required", code: key ? "key_invalid" : "key_required" }, { status: 401 });
      if (method !== "GET") return Response.json({ error: "Read only", code: "read_only" }, { status: 403 });
    }
    if (action === "keys" && method === "POST") {
      const made1 = `Newkey${String(made.length + 1).padStart(10, "0")}`;
      made.push(made1);
      board.keys.push(made1);
      return Response.json({ ok: true, key: made1, id: `k${made.length}`, hint: made1.slice(0, 4), createdAt: 0 }, { status: 201 });
    }
    if (action === "access") {
      if (method === "GET") return Response.json({ protected: board.keys.length > 0, publicAccess: board.publicAccess });
      if (!board.keys.length) return Response.json({ error: "Add a key first." }, { status: 400 });
      board.publicAccess = body.publicAccess;
      return Response.json({ ok: true, protected: true, publicAccess: board.publicAccess });
    }
    return Response.json({ project: { title: board.title } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(git = true) {
  const dir = mkdtempSync(join(tmpdir(), "kban-registry-"));
  dirs.push(dir);
  if (git) spawnSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

function registry() {
  const db = new Database(":memory:");
  migrate(db);
  return { db, registry: new ProjectRegistry(db, sealer, ORIGIN) };
}

const boardId = () => toShortId(crypto.randomUUID());

test("migrate is idempotent", () => {
  const db = new Database(":memory:");
  migrate(db);
  migrate(db);
  expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(11);
});

test("creates a protected board for a new repository and links it", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const { project, keyInHistory } = await r.add({ path: repo, newTitle: "Rocket" });
  expect(project).toMatchObject({ title: "Rocket", origin: ORIGIN, repoPath: repo, hasKey: true });
  expect(keyInHistory).toBe(false);
  expect(requests[0]!.body).toMatchObject({ ops: [{ type: "init", title: "Rocket" }] });

  // It has a key, and people without one can look but not change it.
  expect(made).toHaveLength(1);
  expect(boards.get(project.id)).toMatchObject({ keys: made, publicAccess: "read" });
  expect(requests.find((q) => q.method === "PUT")).toMatchObject({ key: made[0], body: { publicAccess: "read" } });
  expect(r.key(project.id)).toBe(made[0]!);

  const link = readLinkFile(repo)!;
  expect(link.project).toBe(project.url);
  expect(link.agent).toBe("claude");
  expect(link.key).toBe(made[0]!);
  expect(readFileSync(join(repo, ".gitignore"), "utf8")).toContain(".kban\n");
  expect(spawnSync("git", ["check-ignore", "-q", ".kban"], { cwd: repo }).status).toBe(0);
  expect(r.list()).toEqual([project]);
});

test("uses the repository's .kban file and its key, and keeps the key sealed", async () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Secret plans", [KEY]));
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/secret-plans/${id}`, agent: "bot", key: KEY }));

  const info = r.inspect(repo);
  expect(info).toMatchObject({ isGitRepo: true, alreadyAdded: false, link: { hasKey: true } });

  const { project } = await r.add({ path: repo });
  expect(project).toMatchObject({ id, title: "Secret plans", hasKey: true });
  expect(r.key(id)).toBe(KEY);
  const stored = db.prepare("SELECT key_sealed FROM projects").get() as { key_sealed: Uint8Array };
  expect(new TextDecoder().decode(stored.key_sealed)).not.toContain(KEY);
  // The next launch unseals it again.
  const relaunched = new ProjectRegistry(db, sealer, ORIGIN);
  expect(relaunched.key(id)).toBeNull();
  await relaunched.unsealKeys();
  expect(relaunched.key(id)).toBe(KEY);
  // The link file is left as it was.
  expect(readLinkFile(repo)!.agent).toBe("bot");
  expect(r.inspect(repo).alreadyAdded).toBe(true);
});

test("links a pasted board and writes its key into .kban", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Shared", [KEY]));

  const missing = await addProject(r, { path: repo, projectUrl: `${ORIGIN}/p/shared/${id}` });
  expect(missing).toMatchObject({ ok: false, needsKey: true });
  const wrong = await addProject(r, { path: repo, projectUrl: `${ORIGIN}/p/shared/${id}`, key: "Zzzzzzzzzzzzzzzz" });
  expect(wrong).toMatchObject({ ok: false, needsKey: true, error: "That key doesn't open this board." });

  const added = await addProject(r, { path: repo, projectUrl: `${ORIGIN}/p/shared/${id}`, key: KEY });
  expect(added).toMatchObject({ ok: true, project: { id, title: "Shared", hasKey: true } });
  expect(readLinkFile(repo)!.key).toBe(KEY);
  expect(requests.at(-1)!.key).toBe(KEY);
});

test("an open board gets a key when it's added, written into the folder's own link file", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Open"));
  writeFileSync(join(repo, ".kanban"), JSON.stringify({ project: `${ORIGIN}/p/open/${id}`, agent: "bot" }));

  const { project, keyInHistory } = await r.add({ path: repo });
  expect(project).toMatchObject({ id, hasKey: true });
  expect(keyInHistory).toBe(false);
  expect(boards.get(id)).toMatchObject({ keys: made, publicAccess: "read" });
  expect(readLinkFile(repo)).toMatchObject({ path: join(repo, ".kanban"), agent: "bot", key: made[0] });
});

test("a key made for a tracked link file stays out of it, and out of the repository's history", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Tracked"));
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/tracked/${id}` }));
  spawnSync("git", ["add", "-f", ".kban"], { cwd: repo });

  const { project, keyInHistory } = await r.add({ path: repo });
  expect(project.hasKey).toBe(true);
  expect(keyInHistory).toBe(false);
  expect(readLinkFile(repo)!.key).toBeUndefined();
});

test("a board protected by someone else stays as it is: the app makes no key for it", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Theirs", [KEY], "read"));
  const { project } = await r.add({ path: repo, projectUrl: `${ORIGIN}/p/theirs/${id}` });
  expect(project.hasKey).toBe(false);
  expect(made).toEqual([]);
  expect(await r.protect(id)).toBe(false);
  expect(made).toEqual([]);
  expect(requests.filter((q) => q.method !== "GET")).toEqual([]);
});

test("protect gives a project added before keys its board's first key, once", async () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Old"));
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/old/${id}`, agent: "claude" }));
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ORIGIN, "Old", repo, null, 0);

  // Asked twice at once (at launch, and as the board connects): one key.
  expect(await Promise.all([r.protect(id), r.protect(id)])).toEqual([true, true]);
  expect(made).toHaveLength(1);
  expect(r.key(id)).toBe(made[0]!);
  expect(boards.get(id)).toMatchObject({ keys: made, publicAccess: "read" });
  expect(readLinkFile(repo)).toMatchObject({ agent: "claude", key: made[0] });
  expect(await r.protect(id)).toBe(false);
  expect(made).toHaveLength(1);

  // Stored sealed, for the next launch.
  const relaunched = new ProjectRegistry(db, sealer, ORIGIN);
  await relaunched.unsealKeys();
  expect(relaunched.key(id)).toBe(made[0]!);
});

test("protect leaves a link file alone that points at another board, and keeps the key if access can't be set", async () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Old"));
  const elsewhere = JSON.stringify({ project: `${ORIGIN}/p/other/${boardId()}` });
  writeFileSync(join(repo, ".kban"), elsewhere);
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ORIGIN, "Old", repo, null, 0);

  const fetch = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    init?.method === "PUT" ? Response.json({ error: "Down" }, { status: 503 }) : fetch(input, init)) as typeof globalThis.fetch;
  const error = console.error;
  console.error = () => {};
  try {
    expect(await r.protect(id)).toBe(true);
  } finally {
    console.error = error;
  }
  expect(r.key(id)).toBe(made[0]!);
  expect(boards.get(id)).toMatchObject({ keys: made, publicAccess: "none" });
  expect(readFileSync(join(repo, ".kban"), "utf8")).toBe(elsewhere);
});

test("refuses folders that aren't repositories, repeats and bad links", async () => {
  const { registry: r } = registry();
  expect(await addProject(r, { path: tempDir(false), newTitle: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("isn't a git repository") });

  const repo = tempDir();
  expect(await addProject(r, { path: repo, projectUrl: "not a link" })).toMatchObject({ ok: false });
  expect(await addProject(r, { path: repo, projectUrl: `${ORIGIN}/p/x/${boardId()}` })).toMatchObject({ ok: false, error: "There's no board at that link." });
  expect(await addProject(r, { path: repo, projectUrl: `${ORIGIN}/p/x/${boardId()}`, key: "short" })).toMatchObject({ ok: false, error: expect.stringContaining("isn't a project key") });
  expect(await addProject(r, { path: repo })).toMatchObject({ ok: false, error: expect.stringContaining("Paste the board's link") });

  const { project } = await r.add({ path: repo, newTitle: "One" });
  expect(await addProject(r, { path: repo, newTitle: "Two" })).toMatchObject({ ok: false, error: expect.stringContaining("already in the app") });

  // One repository per board.
  const other = tempDir();
  expect(await addProject(r, { path: other, projectUrl: project.url })).toMatchObject({ ok: false, error: expect.stringContaining("already linked") });
  expect(existsSync(join(other, ".kban"))).toBe(false);
});

test("remove forgets the project but leaves the repository linked", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const { project } = await r.add({ path: repo, newTitle: "Gone" });
  r.remove(project.id);
  expect(r.list()).toEqual([]);
  expect(readLinkFile(repo)).not.toBeNull();
});

test("reports a tracked .kban, whose key is in the repository's history", async () => {
  const repo = tempDir();
  writeFileSync(join(repo, ".kban"), "{}");
  spawnSync("git", ["add", "-f", ".kban"], { cwd: repo });
  expect(ignoreLinkFile(repo)).toEqual({ tracked: true });
  // Running it again doesn't add the entry twice.
  ignoreLinkFile(repo);
  expect(readFileSync(join(repo, ".gitignore"), "utf8").match(/^\.kban$/gm)).toHaveLength(1);
});

test("setKey takes effect at once, stores the key sealed, and the last call wins", async () => {
  const { db, registry: r } = registry();
  const id = boardId();
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ORIGIN, "P", "/repo", null, 0);
  const first = r.setKey(id, KEY);
  expect(r.key(id)).toBe(KEY);
  const second = r.setKey(id, "Zyxwvuts98765432");
  await Promise.all([first, second]);
  const relaunched = new ProjectRegistry(db, sealer, ORIGIN);
  await relaunched.unsealKeys();
  expect(relaunched.key(id)).toBe("Zyxwvuts98765432");

  await r.setKey(id, null);
  expect(r.key(id)).toBeNull();
  expect(r.get(id)!.hasKey).toBe(false);
});

test("a key that won't unseal counts as none", async () => {
  const { db } = registry();
  const id = boardId();
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ORIGIN, "P", "/repo", new Uint8Array([1]), 0);
  const broken: Sealer = { ...sealer, open: async () => Promise.reject(new Error("Keychain said no")) };
  const r = new ProjectRegistry(db, broken, ORIGIN);
  const error = console.error;
  console.error = () => {};
  try {
    await r.unsealKeys();
  } finally {
    console.error = error;
  }
  expect(r.key(id)).toBeNull();
});
