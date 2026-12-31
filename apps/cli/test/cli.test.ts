import { describe, expect, test } from "bun:test";
import {
  activeAgent,
  cardLine,
  cardRef,
  doneColumn,
  envSetting,
  findCard,
  findColumn,
  logEntry,
  nextCard,
  parseArgs,
  parseProjectRef,
  progressColumn,
  todoColumn,
} from "../src/lib";
import { importDoc, exportDoc } from "@kban/shared/validate";
import { claudeSkill } from "../src/claude-skill";

const board = exportDoc(
  importDoc({
    title: "Demo",
    columns: [
      {
        name: "Backlog",
        cards: [
          { title: "low one", priority: "low" },
          { title: "urgent", priority: "high" },
          { title: "taken", priority: "high", assignee: "codex" },
        ],
      },
      { name: "Doing", cards: [] },
      { name: "Review", cards: [] },
      { name: "Shipped", cards: [] },
    ],
  }),
);

describe("parseArgs", () => {
  test("positionals, value flags, boolean flags and --", () => {
    const args = parseArgs(["add", "Fix", "bug", "--priority", "high", "--size=s", "--json", "--", "--literal"]);
    expect(args._).toEqual(["add", "Fix", "bug", "--literal"]);
    expect(args.flags).toEqual({ priority: "high", size: "s", json: true });
  });
  test("a value flag without a value is a usage error", () => {
    expect(() => parseArgs(["add", "--column"])).toThrow("--column needs a value");
  });
});

describe("project references", () => {
  const SHORT = "1pv7XjjQP9gM4BRBqypgrb";
  test("page URLs, API URLs, short ids and UUIDs", () => {
    expect(parseProjectRef(`https://k.example/p/my-board/${SHORT}/docs`, "https://default")).toEqual({
      origin: "https://k.example",
      id: SHORT,
    });
    expect(parseProjectRef(`https://k.example/api/p/${SHORT}/llms.txt`, "https://default").id).toBe(SHORT);
    expect(parseProjectRef("3c5f5d83-d805-4e41-bba5-7a69e0ea588b", "https://default/")).toEqual({
      origin: "https://default",
      id: SHORT,
    });
    expect(() => parseProjectRef("https://k.example/p/nope", "x")).toThrow();
    // The app moved from kanban.infopanel.org, so old .kanban files point at the new host.
    expect(parseProjectRef(`https://kanban.infopanel.org/p/my-board/${SHORT}`, "x").origin).toBe("https://kban.dev");
    // Keys never travel in links, so one tacked onto a URL is ignored.
    expect(parseProjectRef(`https://k.example/p/my-board/${SHORT}#key=AbCd1234EfGh5678`, "x")).toEqual({
      origin: "https://k.example",
      id: SHORT,
    });
  });
});

describe("board lookups", () => {
  test("cards by number or #number", () => {
    expect(findCard(board, "2").title).toBe("urgent");
    expect(findCard(board, "#2").column.name).toBe("Backlog");
    expect(() => findCard(board, "#99")).toThrow("No card #99");
    expect(cardRef("#12")).toBe(12);
    expect(cardRef("abc")).toBe("abc");
  });

  test("columns by name or unique prefix", () => {
    expect(findColumn(board, "doing").name).toBe("Doing");
    expect(findColumn(board, "rev").name).toBe("Review");
    expect(() => findColumn(board, "x")).toThrow("Columns: Backlog, Doing, Review, Shipped");
  });

  test("start/done targets are found by name, with positional fallbacks", () => {
    expect(progressColumn(board).name).toBe("Doing");
    expect(doneColumn(board).name).toBe("Shipped");
    const plain = exportDoc(importDoc({ columns: [{ name: "Todo" }, { name: "Now" }, { name: "Later" }] }));
    expect(progressColumn(plain).name).toBe("Now");
    expect(doneColumn(plain).name).toBe("Later");
  });

  test("next looks in a Todo-like column, else the first", () => {
    expect(todoColumn(board).name).toBe("Backlog");
    const todo = exportDoc(importDoc({ columns: [{ name: "Backlog" }, { name: "To do" }, { name: "In progress" }] }));
    expect(todoColumn(todo).name).toBe("To do");
    const next = exportDoc(importDoc({ columns: [{ name: "Ideas" }, { name: "Up next" }] }));
    expect(todoColumn(next).name).toBe("Up next");
  });

  test("next picks the highest-priority unclaimed card", () => {
    expect(nextCard(board.project.columns[0]!)?.title).toBe("urgent");
    expect(nextCard(board.project.columns[1]!)).toBeUndefined();
  });
});

describe("formatting", () => {
  test("card lines", () => {
    expect(cardLine(findCard(board, "3"))).toBe("#3 taken  [high]  @codex");
    expect(cardLine(findCard(board, "1"))).toBe("#1 low one  [low]");
  });
  test("log entries", () => {
    const at = Date.UTC(2026, 9, 15, 14, 3);
    expect(logEntry("tests pass", "claude", at)).toBe("**2026-10-15 14:03 UTC · claude:** tests pass");
    expect(logEntry("line 1\nline 2", "claude", at, "done")).toBe(
      "**2026-10-15 14:03 UTC · claude — done:**\n\nline 1\nline 2",
    );
  });
});

describe("activity lines", () => {
  test("show who made each change", async () => {
    const { formatActivity } = await import("../src/lib");
    const at = Date.UTC(2026, 9, 17, 9, 30);
    const card = { id: "c", number: 7, title: "user field" };
    const moved = { kind: "card.moved", card, from: { id: "a", name: "Backlog" }, to: { id: "b", name: "Done" }, at, seq: 1 } as const;
    expect(formatActivity({ ...moved, user: "agent" })).toBe("2026-10-17 09:30 UTC  agent  #7 user field: Backlog → Done");
    expect(formatActivity({ ...moved, user: "user" })).toBe("2026-10-17 09:30 UTC  user   #7 user field: Backlog → Done");
    expect(formatActivity(moved)).toBe("2026-10-17 09:30 UTC         #7 user field: Backlog → Done");
  });
});

describe("environment settings", () => {
  test("only active agent shell markers identify a provider", () => {
    expect(activeAgent({ CLAUDECODE: "1" })).toBe("claude");
    expect(activeAgent({ CLAUDE_CODE_SESSION_ID: "session" })).toBe("claude");
    expect(activeAgent({ CODEX_THREAD_ID: "thread" })).toBe("codex");
    expect(activeAgent({ CODEX_SESSION_ID: "session" })).toBe("codex");
    expect(activeAgent({ GEMINI_CLI: "1" })).toBe("gemini");
    expect(activeAgent({ GEMINI_CLI: "0", CLAUDECODE: "0", CODEX_HOME: "/tmp", CLAUDE_AGENT_SDK_VERSION: "1" })).toBeUndefined();
  });

  test("KBAN_ wins over KANBAN_, the prefix from before the rename", () => {
    expect(envSetting({ KBAN_KEY: "a", KANBAN_KEY: "b" }, "KEY")).toBe("a");
    expect(envSetting({ KANBAN_KEY: "b" }, "KEY")).toBe("b");
    expect(envSetting({ KBAN_KEY: "" }, "KEY")).toBeUndefined();
  });
});

describe("Claude Code skill", () => {
  test("is a kban skill that points at the serving origin", () => {
    const skill = claudeSkill("https://example.test");
    expect(skill).toStartWith("---\nname: kban\n");
    expect(skill).toContain("curl -fsSL https://example.test/install | sh");
    expect(skill).toContain("$ARGUMENTS");
    expect(skill).toContain("kban next --json");
  });

  test("decides which cards parallel subagents can do before working through the column", () => {
    const skill = claudeSkill("https://example.test");
    const parallel = skill.indexOf("### Decide whether to use parallel subagents");
    expect(parallel).toBeGreaterThan(skill.indexOf("## `next`: work through the Todo column"));
    expect(parallel).toBeLessThan(skill.indexOf("1. Run `kban next --json`"));
    const text = skill.replace(/\s+/g, " ");
    expect(text).toContain("they change different files and no card needs another card's changes");
    expect(text).toContain("when they change the same files, when one card depends on another, or when a card needs input from the user");
    expect(text).toContain("integrate their changes and run the tests and the type checks on the result");
  });
});

describe("comments", () => {
  const at = Date.UTC(2026, 9, 17, 9, 30);
  const comments = [
    { id: "k1", author: "Ryan", by: "user" as const, text: "Use the v2 API\nand add tests", createdAt: at },
    { id: "k2", author: "claude", by: "agent" as const, text: "On it", createdAt: at, readAt: at },
    { id: "k3", author: "", by: "user" as const, text: "Thanks", createdAt: at, readAt: at },
  ];

  test("formatComment marks people's unread comments", async () => {
    const { formatComment } = await import("../src/lib");
    expect(formatComment(comments[0]!)).toBe("2026-10-17 09:30 UTC  Ryan (person, unread)\n  Use the v2 API\n  and add tests\n");
    expect(formatComment(comments[1]!)).toBe("2026-10-17 09:30 UTC  claude (agent)\n  On it\n");
    expect(formatComment(comments[2]!)).toBe("2026-10-17 09:30 UTC  someone (person)\n  Thanks\n");
  });

  test("the board line and card show unread comments from people", async () => {
    const { formatCard } = await import("../src/lib");
    const card = { ...findCard(board, "1"), comments };
    expect(cardLine(card)).toBe("#1 low one  [low]  (1 unread comment)");
    const shown = formatCard(card, { origin: "https://k.example", id: "abc" }, "Demo");
    expect(shown).toContain("Comments (3)\n\n2026-10-17 09:30 UTC  Ryan (person, unread)");
  });

  test("a comment in the activity feed", async () => {
    const { formatActivity } = await import("../src/lib");
    const entry = { kind: "card.commented", card: { id: "c", number: 7, title: "Fix" }, author: "Ryan", text: "Use\nv2", seq: 1, at, user: "user" } as const;
    expect(formatActivity(entry)).toBe("2026-10-17 09:30 UTC  user   #7 Fix: comment from Ryan — Use v2");
  });

  test("the Claude Code skill tells agents to read comments", () => {
    expect(claudeSkill("https://example.test")).toContain("kban comments <number>");
  });
});
