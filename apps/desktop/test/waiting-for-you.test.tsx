import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Approval } from "../src/ipc/contract";
import type { Waiting } from "../src/renderer/chat/model";
import type { ApprovalAnswer } from "../src/renderer/chat/WaitingForYou";
import { parseQuestions, type QuestionAnswers } from "../src/ipc/questions";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let WaitingForYou: typeof import("../src/renderer/chat/WaitingForYou").WaitingForYou;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ WaitingForYou } = await import("../src/renderer/chat/WaitingForYou"));
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
});

const approval = (id: string, more: Partial<Approval> = {}): Waiting => {
  const a: Approval = { id, sessionId: "s1", toolName: "Bash", input: {}, summary: `Bash: ${id}`, createdAt: 1, canAlwaysAllow: false, ...more };
  return { kind: "approval", key: `approval:${id}`, at: a.createdAt, approval: a };
};
const question = (text: string): Waiting => ({ kind: "question", key: `question:1:${text}`, at: 1, question: text });

/** The chat, with the pinned block and a composer under it, plus a field in another pane. */
function mount(items: Waiting[]) {
  const answers: { id: string; answer: ApprovalAnswer }[] = [];
  const replies: { id: string; answers: QuestionAnswers }[] = [];
  let answerFocused = 0;
  const outside = document.createElement("input");
  const chat = document.createElement("aside");
  chat.className = "chat";
  const host = document.createElement("div");
  const composer = document.createElement("textarea");
  chat.append(host, composer);
  document.body.append(outside, chat);
  const root = createRoot(host);
  const render = (next: Waiting[]) =>
    act(() =>
      root.render(
        <WaitingForYou
          items={next}
          answerId="answer"
          onRespond={(a, answer) => answers.push({ id: a.id, answer })}
          onAnswer={(a, given) => replies.push({ id: a.id, answers: given })}
          onFocusAnswer={() => {
            answerFocused++;
            composer.focus();
          }}
        />,
      ),
    );
  render(items);
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) ?? null;
  return { host, outside, composer, answers, replies, render, button, answerFocused: () => answerFocused };
}

test("shows nothing while the agent waits for nothing", () => {
  const { host } = mount([]);
  expect(host.innerHTML).toBe("");
});

test("pins the oldest item, says how many are queued, and moves to the next once answered", () => {
  const { host, answers, render, button } = mount([approval("a1"), approval("a2"), question("Which database?")]);
  expect(host.querySelector(".chat-waiting")?.getAttribute("aria-label")).toBe("Waiting for you");
  expect(host.querySelector(".chat-waiting-count")?.textContent).toBe("1 of 3");
  expect(host.querySelector(".chat-waiting-title")?.textContent).toBe("Allow Bash?");
  expect(host.querySelector(".chat-waiting-summary")?.textContent).toBe("Bash: a1");

  act(() => button("Allow")!.click());
  expect(answers).toEqual([{ id: "a1", answer: { allow: true } }]);

  // The chat hides what was answered; the next one comes up, with focus on it.
  render([approval("a2"), question("Which database?")]);
  expect(host.querySelector(".chat-waiting-summary")?.textContent).toBe("Bash: a2");
  expect(host.querySelector(".chat-waiting-count")?.textContent).toBe("1 of 2");
  expect(document.activeElement).toBe(host.querySelector<HTMLElement>(".chat-waiting-item"));
});

test("an approval takes focus when it comes up, as a dialog named for the tool", () => {
  const { host } = mount([approval("a1")]);
  const item = host.querySelector<HTMLElement>(".chat-waiting-item")!;
  expect(document.activeElement).toBe(item);
  expect(item.getAttribute("role")).toBe("alertdialog");
  expect(document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent).toBe("Allow Bash?");
  expect(document.getElementById(item.getAttribute("aria-describedby")!)?.textContent).toBe("Bash: a1");
  expect(host.querySelector(".chat-waiting-count")).toBeNull();
});

test("doesn't take focus from another pane, or from a message being typed", () => {
  const first = mount([]);
  first.outside.focus();
  first.render([approval("a1")]);
  expect(document.activeElement).toBe(first.outside);
  document.body.innerHTML = "";

  const second = mount([]);
  second.composer.value = "half a thought";
  second.composer.focus();
  second.render([approval("a1")]);
  expect(document.activeElement).toBe(second.composer);
});

test("deny sends the reason, from the button or Enter in the reason field", () => {
  const { host, answers, button } = mount([approval("a1")]);
  const reason = host.querySelector<HTMLInputElement>(".chat-approval-reason")!;
  act(() => button("Deny")!.click());
  expect(answers.at(-1)).toEqual({ id: "a1", answer: { allow: false } });

  act(() => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(reason, "  not on main  ");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    reason.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(answers.at(-1)).toEqual({ id: "a1", answer: { allow: false, reason: "not on main" } });
});

test("always allow shows only when Claude Code offered a rule for it", () => {
  const plain = mount([approval("a1")]);
  expect(plain.button("Always allow")).toBeNull();
  document.body.innerHTML = "";

  const offered = mount([approval("a2", { canAlwaysAllow: true })]);
  act(() => offered.button("Always allow")!.click());
  expect(offered.answers).toEqual([{ id: "a2", answer: { allow: true, always: true } }]);
});

test("a question shows its text, describes the composer and sends focus to it", () => {
  const { host, composer, answerFocused } = mount([question("Which **database**?")]);
  const item = host.querySelector<HTMLElement>(".chat-waiting-item")!;
  expect(item.getAttribute("aria-describedby")).toBe("answer");
  expect(document.getElementById("answer")?.textContent).toContain("Which database?");
  expect(document.getElementById("answer")?.querySelector("strong")?.textContent).toBe("database");
  expect(answerFocused()).toBe(1);
  expect(document.activeElement).toBe(composer);
});

/** An AskUserQuestion approval, as the runtime makes it. */
const asks = (id: string, input: Record<string, unknown>): Waiting =>
  approval(id, { toolName: "AskUserQuestion", input, summary: "AskUserQuestion", questions: parseQuestions(input) });

const DB = {
  question: "Which database should we use?",
  header: "Database",
  multiSelect: false,
  options: [
    { label: "Postgres", description: "Relational, hosted", preview: "CREATE TABLE cards (...);" },
    { label: "SQLite", description: "A file on disk" },
  ],
};
const FEATURES = {
  question: "Which features do you want?",
  header: "Features",
  multiSelect: true,
  options: [
    { label: "Search", description: "Full text" },
    { label: "Export", description: "CSV" },
    { label: "Sync", description: "Live" },
  ],
};

/** Sets an input's value the way React hears it. */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("an agent's questions show their text and options, never a bare Allow prompt", () => {
  const { host, button } = mount([asks("q1", { questions: [DB] })]);
  expect(host.querySelector(".chat-waiting-title")?.textContent).toBe("The agent asks");
  expect(host.textContent).toContain("Which database should we use?");
  expect(host.querySelector(".chat-question-header")?.textContent).toBe("Database");
  expect([...host.querySelectorAll(".chat-question-label")].map((l) => l.textContent)).toEqual(["Postgres", "SQLite"]);
  expect(host.textContent).toContain("Relational, hosted");
  expect(button("Allow")).toBeNull();
  expect(button("Deny")).toBeNull();
  expect(host.textContent).not.toContain("Allow AskUserQuestion");
  // Nothing picked yet: nothing to send.
  expect(button("Answer")!.disabled).toBe(true);
  // Focus goes to the first option.
  expect(document.activeElement).toBe(host.querySelector(".chat-question input"));
});

test("picking an option answers by question text, with its preview", () => {
  const { host, replies, button } = mount([asks("q1", { questions: [DB] })]);
  const radios = [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")];
  act(() => radios[0]!.click());
  expect(host.querySelector(".chat-question-preview")?.textContent).toBe("CREATE TABLE cards (...);");
  act(() => button("Answer")!.click());
  expect(replies).toEqual([
    { id: "q1", answers: { answers: { "Which database should we use?": "Postgres" }, annotations: { "Which database should we use?": { preview: "CREATE TABLE cards (...);" } } } },
  ]);
});

test("typing in Other answers in the user's own words", () => {
  const { host, replies, button } = mount([asks("q1", { questions: [DB] })]);
  act(() => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[0]!.click());
  type(host.querySelector<HTMLInputElement>("input[type=text]")!, "DuckDB");
  // Typing picks Other instead of the option picked before.
  expect(host.querySelector<HTMLInputElement>("input[aria-label=Other]")!.checked).toBe(true);
  act(() => button("Answer")!.click());
  expect(replies).toEqual([{ id: "q1", answers: { answers: { "Which database should we use?": "DuckDB" } } }]);
});

test("several questions, one multi-select, all need an answer before it's sent", () => {
  const { host, replies, button } = mount([asks("q1", { questions: [DB, FEATURES] })]);
  expect(host.querySelector(".chat-waiting-title")?.textContent).toBe("The agent asks 2 questions");
  expect(host.querySelectorAll(".chat-question")).toHaveLength(2);
  act(() => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click());
  expect(button("Answer")!.disabled).toBe(true);
  const boxes = [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  // Three options and Other.
  expect(boxes).toHaveLength(4);
  act(() => boxes[2]!.click());
  act(() => boxes[0]!.click());
  type(host.querySelectorAll<HTMLInputElement>("input[type=text]")[1]!, "Undo");
  act(() => button("Answer")!.click());
  expect(replies).toEqual([
    { id: "q1", answers: { answers: { "Which database should we use?": "SQLite", "Which features do you want?": "Search, Sync, Undo" } } },
  ]);
});

test("Skip tells the agent the user didn't answer", () => {
  const { answers, button } = mount([asks("q1", { questions: [DB] })]);
  act(() => button("Skip")!.click());
  expect(answers).toEqual([{ id: "q1", answer: { allow: false, reason: "The user skipped the questions without answering." } }]);
});

test("questions the app can't read still aren't a bare Allow prompt", () => {
  const { host, button } = mount([asks("q1", { questions: "?" })]);
  expect(host.textContent).toContain("couldn't read the agent's questions");
  expect(button("Allow")).toBeNull();
  expect(button("Skip")).not.toBeNull();
});
