import { expect, test } from "bun:test";
import { buildAnswers, draftAnswer, emptyDraft, isAskUserQuestion, parseQuestions, questionsSummary, readAnswers, type AgentQuestion } from "../src/ipc/questions";

test("knows AskUserQuestion whatever its casing or MCP prefix, and nothing else", () => {
  expect(isAskUserQuestion("AskUserQuestion")).toBe(true);
  expect(isAskUserQuestion("askuserquestion")).toBe(true);
  expect(isAskUserQuestion("mcp__some_server__AskUserQuestion")).toBe(true);
  expect(isAskUserQuestion("Bash")).toBe(false);
  expect(isAskUserQuestion("AskUserQuestions")).toBe(false);
  expect(isAskUserQuestion("mcp__kban__request_human")).toBe(false);
});

test("reads every input shape: several questions, multi-select, previews; drops what it can't read", () => {
  const questions = parseQuestions({
    questions: [
      { question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "Hosted", preview: "```sql\nselect 1\n```" }, { label: "SQLite", description: "File" }] },
      { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "Search", description: "" }, { label: "", description: "no label" }, null] },
      { header: "No text", options: [] },
      "nonsense",
      { question: "Your name?", isOther: false, isSecret: true, options: null },
    ],
  });
  expect(questions).toEqual([
    { question: "Which database?", header: "DB", multiSelect: false, other: true, secret: false, options: [{ label: "Postgres", description: "Hosted", preview: "```sql\nselect 1\n```" }, { label: "SQLite", description: "File" }] },
    { question: "Which features?", header: "Features", multiSelect: true, other: true, secret: false, options: [{ label: "Search", description: "" }] },
    // No options: typing is the only way to answer, whatever isOther says.
    { question: "Your name?", header: "", multiSelect: false, other: true, secret: true, options: [] },
  ]);
  expect(questionsSummary(questions)).toBe("Which database?\nWhich features?\nYour name?");
  expect(parseQuestions(null)).toEqual([]);
  expect(parseQuestions({ questions: "?" })).toEqual([]);
  expect(parseQuestions({ questions: [{ question: "Pick", isOther: false, options: [{ label: "A", description: "" }] }] })[0]!.other).toBe(false);
});

const single: AgentQuestion = { question: "Which?", header: "", multiSelect: false, other: true, secret: false, options: [{ label: "A", description: "", preview: "pa" }, { label: "B", description: "" }] };
const multi: AgentQuestion = { ...single, question: "Which ones?", multiSelect: true };

test("a draft's answer: one option, Other instead, or several comma-separated in the agent's order", () => {
  expect(draftAnswer(single, emptyDraft())).toBe("");
  expect(draftAnswer(single, { picked: ["B"], other: "", otherPicked: false })).toBe("B");
  expect(draftAnswer(single, { picked: [], other: " mine ", otherPicked: true })).toBe("mine");
  // Typed text that isn't picked doesn't count.
  expect(draftAnswer(single, { picked: ["A"], other: "mine", otherPicked: false })).toBe("A");
  expect(draftAnswer(multi, { picked: ["B", "A"], other: "C", otherPicked: true })).toBe("A, B, C");
  expect(draftAnswer({ ...single, other: false }, { picked: [], other: "x", otherPicked: true })).toBe("");
});

test("answers are keyed by question text, with the picked option's preview, once every question has one", () => {
  expect(buildAnswers([single, multi], [{ picked: ["A"], other: "", otherPicked: false }, emptyDraft()])).toBeNull();
  expect(buildAnswers([single, multi], [{ picked: ["A"], other: "", otherPicked: false }, { picked: ["B"], other: "", otherPicked: false }])).toEqual({
    answers: { "Which?": "A", "Which ones?": "B" },
    annotations: { "Which?": { preview: "pa" } },
  });
  expect(buildAnswers([single], [{ picked: [], other: "own", otherPicked: true }])).toEqual({ answers: { "Which?": "own" } });
});

test("answers from the renderer are checked before they reach the agent", () => {
  expect(readAnswers(null)).toBeNull();
  expect(readAnswers({ answers: "x" })).toBeNull();
  expect(readAnswers({ answers: { a: "1", b: 2 }, annotations: { a: { preview: "p", notes: 3 }, b: "x" } })).toEqual({ answers: { a: "1" }, annotations: { a: { preview: "p" } } });
});
