import { describe, expect, test } from "bun:test";
import { LIMITS } from "@kban/shared/types";
import { PROJECT_FULL } from "../src/project-size";
import { FakeProject, installRuntime, type Room } from "./fake-room";

installRuntime();
// Imported through a variable so tsc doesn't follow it into `cloudflare:workers` (see project-room.test.ts).
const roomModule = "../src/project-room.ts";
const { ProjectRoom } = (await import(roomModule)) as { ProjectRoom: new (ctx: unknown, env: unknown) => Room };

async function project(): Promise<FakeProject> {
  const p = new FakeProject(ProjectRoom);
  p.evict();
  const res = await p.ops([{ type: "init", title: "Board", columns: ["Todo", "Done"] }, { type: "addCard", column: "Todo", card: { title: "First" } }]);
  expect(res.status).toBe(200);
  return p;
}

const firstCard = async (p: FakeProject) => (await p.get("export")).body.project.columns[0].cards[0];

describe("comments", () => {
  test("HTTP comments are always an agent's, get an id, and are recorded in the feed", async () => {
    const p = await project();
    const res = await p.ops({ type: "addComment", id: "#1", comment: { author: "claude", by: "user", text: "Started on it" } });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ type: "addComment", number: 1, changed: true });
    const [comment] = (await firstCard(p)).comments;
    expect(comment).toMatchObject({ author: "claude", by: "agent", text: "Started on it" });
    expect(comment.id).toMatch(/^[0-9a-f]{16}$/);
    const [entry] = (await p.get("activity")).body.entries;
    expect(entry).toMatchObject({ kind: "card.commented", user: "agent", author: "claude", text: "Started on it" });
  });

  test("a person's comment over the socket reaches an agent, which marks it read over HTTP", async () => {
    const p = await project();
    const ws = await p.connect();
    const cardId = ws.of("init")[0]!.doc.columns[0]!.cardIds[0]!;
    await p.send(ws, { t: "op", opId: "c-1", op: { type: "addComment", id: cardId, comment: { id: "k1", author: "Ryan", by: "user", text: "Use the v2 API" } } });
    expect(ws.of("activity").at(-1)!.entries[0]).toMatchObject({ kind: "card.commented", user: "user" });
    expect((await firstCard(p)).comments[0].readAt).toBeUndefined();
    expect(await (await p.request("GET", "llms.txt")).text()).toContain("1 unread comment from people");

    // An agent posting its own comment doesn't read the person's.
    await p.ops({ type: "addComment", id: 1, comment: { text: "On it" } });
    expect((await firstCard(p)).comments[0].readAt).toBeUndefined();

    // `by` is forced to "agent" over HTTP, so an agent can't mark its own comments read for the person.
    await p.ops({ type: "readComments", id: 1, by: "user" });
    const comments = (await firstCard(p)).comments;
    expect(comments[0].readAt).toBeNumber();
    expect(comments[1].readAt).toBeUndefined();
    expect(ws.of("op").at(-1)!.op).toEqual({ type: "readComments", id: cardId, by: "agent" });

    // The person opening the card reads the agent's comment.
    await p.send(ws, { t: "op", opId: "r-1", op: { type: "readComments", id: cardId, by: "user" } });
    expect((await firstCard(p)).comments[1].readAt).toBeNumber();
  });

  test("an agent can edit a comment over HTTP by card number; it's marked edited and unread again", async () => {
    const p = await project();
    await p.ops({ type: "addComment", id: 1, comment: { id: "k1", text: "Tests failing" } });
    const res = await p.ops({ type: "editComment", id: "#1", commentId: "k1", text: "Tests passing" });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ type: "editComment", number: 1, changed: true });
    const [comment] = (await firstCard(p)).comments;
    expect(comment).toMatchObject({ id: "k1", by: "agent", text: "Tests passing" });
    expect(comment.editedAt).toBeNumber();
    // Editing isn't a new comment, so the feed keeps only the original.
    expect((await p.get("activity")).body.entries.filter((e: { kind: string }) => e.kind === "card.commented")).toHaveLength(1);
  });

  test("the desktop app's agents can comment as agents over the socket", async () => {
    const p = await project();
    const ws = await p.connect();
    const cardId = ws.of("init")[0]!.doc.columns[0]!.cardIds[0]!;
    await p.send(ws, { t: "op", opId: "a-1", op: { type: "addComment", id: cardId, comment: { id: "k1", author: "claude", by: "agent", text: "Done" } } });
    expect(ws.of("activity").at(-1)!.entries[0]).toMatchObject({ kind: "card.commented", user: "agent" });
    expect((await firstCard(p)).comments[0].by).toBe("agent");
  });

  test("a resent socket comment is not added twice", async () => {
    const p = await project();
    const ws = await p.connect();
    const cardId = ws.of("init")[0]!.doc.columns[0]!.cardIds[0]!;
    const msg = { t: "op", opId: "c-1", op: { type: "addComment", id: cardId, comment: { id: "k1", author: "", by: "user", text: "Hi" } } } as const;
    await p.send(ws, msg);
    p.evict();
    const again = await p.connect();
    await p.send(again, { ...msg, opId: "c-2" });
    expect((await firstCard(p)).comments).toHaveLength(1);
  });

  test("comments count toward the project size limit", async () => {
    const p = new FakeProject(ProjectRoom);
    p.evict();
    const big = "x".repeat(LIMITS.description);
    const cards = Array.from({ length: Math.floor(LIMITS.projectBytes / (LIMITS.description + 200)) - 1 }, (_, i) => ({ title: `Card ${i}`, description: big }));
    expect((await p.request("POST", "import", { body: { project: { title: "Big", columns: [{ name: "Todo", cards }] } } })).status).toBe(200);
    const comments = Array.from({ length: 40 }, () => ({ type: "addComment", id: 1, comment: { text: "y".repeat(LIMITS.comment) } }));
    const res = await p.ops(comments);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe(PROJECT_FULL);
    expect((await firstCard(p)).comments).toBeUndefined();
  });

  test("viewers without a key can't comment", async () => {
    const p = await project();
    const { key } = await (await p.request("POST", "keys")).json() as { key: string };
    await p.request("PUT", "access", { key, body: { publicAccess: "read" } });
    const res = await p.request("POST", "ops", { body: { type: "addComment", id: 1, comment: { text: "hi" } } });
    expect(res.status).toBe(403);
    const viewer = await p.connect();
    await p.send(viewer, { t: "auth", key: null });
    const cardId = viewer.of("init")[0]!.doc.columns[0]!.cardIds[0]!;
    await p.send(viewer, { t: "op", opId: "v-1", op: { type: "addComment", id: cardId, comment: { id: "k1", author: "", by: "user", text: "hi" } } });
    expect(viewer.of("ack")).toEqual([{ t: "ack", opId: "v-1" }]);
    expect((await firstCard(p)).comments).toBeUndefined();
  });

  test("comments survive export and import", async () => {
    const p = await project();
    await p.ops({ type: "addComment", id: 1, comment: { author: "claude", text: "Note" } });
    const file = (await p.get("export")).body;
    const q = new FakeProject(ProjectRoom);
    q.evict();
    expect((await q.request("POST", "import", { body: file })).status).toBe(200);
    expect((await firstCard(q)).comments).toMatchObject([{ author: "claude", by: "agent", text: "Note" }]);
  });
});
