import { expect, test } from "bun:test";
import type { Card } from "@kban/shared/types";
import type { SessionRecord } from "../src/ipc/contract";
import { attachedSession } from "../src/renderer/card-session";

const card = (run?: Card["run"]): Card => ({
  id: "c1",
  number: 1,
  title: "Card",
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  run,
  createdAt: 0,
  updatedAt: 0,
});

const session = (id: string): SessionRecord => ({
  id,
  projectId: "p1",
  cardId: "c1",
  role: "worker",
  cwd: "/repo",
  title: "Card",
  state: "running",
  costUsd: 0,
  error: null,
  forkedFrom: null,
  model: null,
  effort: null,
  provider: "claude",
  externalId: null,
  createdAt: 0,
  updatedAt: 0,
});

const run = (sessionId: string): Card["run"] => ({ state: "running", sessionId, machine: "", person: "", updatedAt: 0 });

test("a card with an agent attached opens that agent's session", () => {
  expect(attachedSession(card(run("s2")), [session("s1"), session("s2")])).toBe("s2");
});

test("a card without an agent opens no session", () => {
  expect(attachedSession(card(), [session("s1")])).toBeNull();
  expect(attachedSession(undefined, [session("s1")])).toBeNull();
});

test("an agent running on another machine has no session here to open", () => {
  expect(attachedSession(card(run("elsewhere")), [session("s1")])).toBeNull();
});
