import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toShortId } from "@kban/shared/ids";
import { migrate } from "../src/main/db";
import { addProject, ProjectRegistry, type Sealer } from "../src/main/registry";
import { ignoreLinkFile, readLinkFile, writeLinkFile, writeLinkKey } from "../src/main/repo-link";

// Keep the developer's own git config, such as a global ignore file, out of the tests.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const ORIGIN = "https://kban.test";
const KEY = "Abcdefgh12345678";

/** Reversible but not plain, like keys older versions of the app sealed into the database. */
const seal = (plain: string) => new TextEncoder().encode([...plain].reverse().join(""));
const sealer: Sealer = { open: async (sealed) => [...new TextDecoder().decode(sealed)].reverse().join("") };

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
  expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(12);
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

test("uses the repository's .kban file and its key, and keeps the key there, not in the database", async () => {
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
  expect(db.prepare("SELECT key_sealed FROM projects").get()).toEqual({ key_sealed: null });
  // The next launch reads it from the file again.
  expect(new ProjectRegistry(db, sealer, ORIGIN).key(id)).toBe(KEY);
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

test("a key made for a tracked link file is written there, with a warning that git tracks it", async () => {
  const { registry: r } = registry();
  const repo = tempDir();
  const id = boardId();
  boards.set(id, fakeBoard("Tracked"));
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/tracked/${id}` }));
  spawnSync("git", ["add", "-f", ".kban"], { cwd: repo });

  const warnings = await quietly("warn", () => r.add({ path: repo }));
  const { project, keyInHistory } = warnings.result;
  expect(project.hasKey).toBe(true);
  expect(keyInHistory).toBe(true);
  expect(readLinkFile(repo)!.key).toBe(made[0]!);
  expect(warnings.messages.join("\n")).toContain("git tracks");
  expect(warnings.messages.join("\n")).not.toContain(made[0]!);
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

  // Kept in the link file, for the next launch, and not in the database.
  expect(new ProjectRegistry(db, sealer, ORIGIN).key(id)).toBe(made[0]!);
  expect(db.prepare("SELECT key_sealed FROM projects").get()).toEqual({ key_sealed: null });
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

/** Runs `fn` with console[level] captured, returning what it logged. */
async function quietly<T>(level: "warn" | "error", fn: () => T | Promise<T>): Promise<{ result: T; messages: string[] }> {
  const original = console[level];
  const messages: string[] = [];
  console[level] = (...args: unknown[]) => void messages.push(args.map(String).join(" "));
  try {
    return { result: await fn(), messages };
  } finally {
    console[level] = original;
  }
}

/** A project row as an older version of the app left it, with its key sealed in the database. */
function legacyProject(db: Database, repo: string, key: string | null, id = boardId()) {
  db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, ORIGIN, "Legacy", repo, key ? seal(key) : null, 0);
  return id;
}

const sealedKey = (db: Database, id: string) => (db.prepare("SELECT key_sealed FROM projects WHERE id = ?").get(id) as { key_sealed: Uint8Array | null }).key_sealed;
const mode = (path: string) => statSync(path).mode & 0o777;

test("setKey writes the key into .kban, making the file if needed, and the last call wins", () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, null);
  r.setKey(id, KEY);
  expect(r.key(id)).toBe(KEY);
  expect(readLinkFile(repo)).toMatchObject({ project: `${ORIGIN}/p/legacy/${id}`, agent: "claude", key: KEY });
  expect(mode(join(repo, ".kban"))).toBe(0o600);
  expect(spawnSync("git", ["check-ignore", "-q", ".kban"], { cwd: repo }).status).toBe(0);

  r.setKey(id, "Zyxwvuts98765432");
  expect(new ProjectRegistry(db, sealer, ORIGIN).key(id)).toBe("Zyxwvuts98765432");
  expect(sealedKey(db, id)).toBeNull();
  expect(r.get(id)!.hasKey).toBe(true);
});

test("removing a key clears it from .kban and keeps the link", () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, null);
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/legacy/${id}`, agent: "bot", key: KEY }));
  expect(r.get(id)!.hasKey).toBe(true);

  r.setKey(id, null);
  expect(r.key(id)).toBeNull();
  expect(r.get(id)!.hasKey).toBe(false);
  const link = readLinkFile(repo)!;
  expect(link).toMatchObject({ project: `${ORIGIN}/p/legacy/${id}`, agent: "bot" });
  expect(link.key).toBeUndefined();
});

test("a key in a .kban that links to another board isn't the project's", () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, null);
  writeFileSync(join(repo, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/other/${boardId()}`, key: KEY }));
  expect(r.key(id)).toBeNull();
});

test("a key that can't be written works until the app quits", async () => {
  const { db, registry: r } = registry();
  const id = legacyProject(db, join(tempDir(), "gone"), null);
  const { messages } = await quietly("error", () => r.setKey(id, KEY));
  expect(messages).toHaveLength(1);
  expect(messages[0]).not.toContain(KEY);
  expect(r.key(id)).toBe(KEY);
  expect(new ProjectRegistry(db, sealer, ORIGIN).key(id)).toBeNull();
  r.setKey(id, null);
  expect(r.key(id)).toBeNull();
});

test("exportKeys moves keys from the database into each repository's .kban, once", async () => {
  const { db, registry: r } = registry();
  // One without a link file, one whose link file has no key, one whose file already has the same key.
  const bare = tempDir();
  const linked = tempDir();
  const same = tempDir();
  const a = legacyProject(db, bare, KEY);
  const b = legacyProject(db, linked, "Bbbbbbbbbbbbbbbb");
  const c = legacyProject(db, same, "Cccccccccccccccc");
  writeFileSync(join(linked, ".kanban"), JSON.stringify({ project: `${ORIGIN}/p/x/${b}`, agent: "bot" }));
  writeFileSync(join(same, ".kban"), JSON.stringify({ project: `${ORIGIN}/p/x/${c}`, key: "Cccccccccccccccc" }));

  const result = await r.exportKeys();
  expect({ ...result, exported: result.exported.sort() }).toEqual({ exported: [a, b, c].sort(), conflicts: [], missing: [], failed: [] });
  expect(readLinkFile(bare)).toMatchObject({ project: `${ORIGIN}/p/legacy/${a}`, key: KEY });
  expect(mode(join(bare, ".kban"))).toBe(0o600);
  expect(readLinkFile(linked)).toMatchObject({ path: join(linked, ".kanban"), agent: "bot", key: "Bbbbbbbbbbbbbbbb" });
  expect(mode(join(linked, ".kanban"))).toBe(0o600);
  for (const repo of [bare, same]) expect(spawnSync("git", ["check-ignore", "-q", ".kban"], { cwd: repo }).status).toBe(0);
  expect(spawnSync("git", ["check-ignore", "-q", ".kanban"], { cwd: linked }).status).toBe(0);
  for (const id of [a, b, c]) expect(sealedKey(db, id)).toBeNull();
  expect([r.key(a), r.key(b), r.key(c)]).toEqual([KEY, "Bbbbbbbbbbbbbbbb", "Cccccccccccccccc"]);

  // The next launch has nothing left to move.
  expect(await new ProjectRegistry(db, sealer, ORIGIN).exportKeys()).toEqual({ exported: [], conflicts: [], missing: [], failed: [] });
});

test("exportKeys keeps a .kban's different key, and the database keeps its own", async () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, KEY);
  const file = JSON.stringify({ project: `${ORIGIN}/p/legacy/${id}`, key: "Filekey123456789" });
  writeFileSync(join(repo, ".kban"), file);

  const { result, messages } = await quietly("warn", () => r.exportKeys());
  expect(result).toEqual({ exported: [], conflicts: [id], missing: [], failed: [] });
  expect(messages.join("\n")).toContain("different key");
  expect(messages.join("\n")).not.toContain(KEY);
  expect(messages.join("\n")).not.toContain("Filekey123456789");
  expect(readFileSync(join(repo, ".kban"), "utf8")).toBe(file);
  expect(sealedKey(db, id)).not.toBeNull();
  expect(r.key(id)).toBe("Filekey123456789");

  // Setting a key settles it: the database no longer keeps one.
  r.setKey(id, "Filekey123456789");
  expect(sealedKey(db, id)).toBeNull();
});

test("exportKeys leaves a .kban that links to another board alone", async () => {
  const { db, registry: r } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, KEY);
  const file = JSON.stringify({ project: `${ORIGIN}/p/other/${boardId()}` });
  writeFileSync(join(repo, ".kban"), file);

  const { result } = await quietly("warn", () => r.exportKeys());
  expect(result.conflicts).toEqual([id]);
  expect(readFileSync(join(repo, ".kban"), "utf8")).toBe(file);
  expect(sealedKey(db, id)).not.toBeNull();
  // It still works until the app quits.
  expect(r.key(id)).toBe(KEY);
});

test("exportKeys keeps the key of a project whose folder is gone, until a later launch can export it", async () => {
  const { db, registry: r } = registry();
  const repo = join(tempDir(false), "repo");
  const id = legacyProject(db, repo, KEY);

  const { result, messages } = await quietly("warn", () => r.exportKeys());
  expect(result).toEqual({ exported: [], conflicts: [], missing: [id], failed: [] });
  expect(messages.join("\n")).not.toContain(KEY);
  expect(sealedKey(db, id)).not.toBeNull();
  expect(r.key(id)).toBe(KEY);

  // The folder is back by the next launch.
  spawnSync("git", ["init", "-q", repo]);
  const relaunched = new ProjectRegistry(db, sealer, ORIGIN);
  expect(await relaunched.exportKeys()).toMatchObject({ exported: [id], missing: [] });
  expect(readLinkFile(repo)!.key).toBe(KEY);
  expect(sealedKey(db, id)).toBeNull();
  expect(relaunched.key(id)).toBe(KEY);
});

test("exportKeys keeps a key that won't unseal in the database, for a later launch", async () => {
  const { db } = registry();
  const repo = tempDir();
  const id = legacyProject(db, repo, KEY);
  const r = new ProjectRegistry(db, { open: async () => Promise.reject(new Error("Keychain said no")) }, ORIGIN);
  const { result } = await quietly("error", () => r.exportKeys());
  expect(result.failed).toEqual([id]);
  expect(r.key(id)).toBeNull();
  expect(sealedKey(db, id)).not.toBeNull();
  expect(existsSync(join(repo, ".kban"))).toBe(false);
});

test("writeLinkKey makes git ignore the link file, says if git tracks it, and can remove the key", () => {
  const repo = tempDir();
  writeFileSync(join(repo, ".gitignore"), "node_modules");
  writeLinkFile(repo, { project: `${ORIGIN}/p/x/${boardId()}` });
  expect(writeLinkKey(readLinkFile(repo)!, KEY)).toEqual({ tracked: false });
  expect(readFileSync(join(repo, ".gitignore"), "utf8")).toMatch(/^node_modules\n# kban.*\n\.kban\n$/);
  expect(mode(join(repo, ".kban"))).toBe(0o600);
  expect(readLinkFile(repo)!.key).toBe(KEY);

  // Already ignored: .gitignore is left as it is.
  const before = readFileSync(join(repo, ".gitignore"), "utf8");
  writeLinkKey(readLinkFile(repo)!, "Zyxwvuts98765432");
  expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe(before);

  spawnSync("git", ["add", "-f", ".kban"], { cwd: repo });
  expect(writeLinkKey(readLinkFile(repo)!, KEY)).toEqual({ tracked: true });
  expect(writeLinkKey(readLinkFile(repo)!, null)).toEqual({ tracked: true });
  expect(readLinkFile(repo)!.key).toBeUndefined();
});

test("writeLinkFile narrows an existing file to its owner", () => {
  const repo = tempDir();
  writeFileSync(join(repo, ".kban"), "{}", { mode: 0o644 });
  writeLinkFile(repo, { project: `${ORIGIN}/p/x/${boardId()}`, key: KEY });
  expect(mode(join(repo, ".kban"))).toBe(0o600);
});
