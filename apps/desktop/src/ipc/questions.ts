/**
 * Claude's AskUserQuestion tool, and Codex's request_user_input, which the app runs through the
 * same path: the agent asks one or more multiple-choice questions, the user picks options or types
 * their own answer, and the answers go back keyed by question text, as the Agent SDK expects
 * (`AskUserQuestionInput` / `AskUserQuestionOutput` in sdk-tools.d.ts).
 *
 * Claude Code asks for the tool through `canUseTool`, like any tool call that needs the user. Allowing
 * it without `answers` in `updatedInput` makes the tool report "The user did not answer the questions.",
 * so the app never shows it as a plain Allow/Deny prompt.
 */

/** The tool's name, as Claude Code calls it. */
export const ASK_USER_QUESTION = "AskUserQuestion";

export interface QuestionOption {
  label: string;
  description: string;
  /** Shown when the option is picked: a mockup, code or a comparison. */
  preview?: string;
}

export interface AgentQuestion {
  /** The full question; answers are keyed by it. */
  question: string;
  /** A short label for it, e.g. "Library". */
  header: string;
  /** The choices; empty for a question answered only in the user's own words. */
  options: QuestionOption[];
  /** More than one option may be picked. */
  multiSelect: boolean;
  /** The user may type their own answer ("Other"). Always true for Claude. */
  other: boolean;
  /** Codex: the answer is a secret, so it's typed in a password field. */
  secret: boolean;
}

/** What goes back to the agent, merged into the tool's input. */
export interface QuestionAnswers {
  /** Question text → answer; multi-select answers are comma-separated. */
  answers: Record<string, string>;
  /** Per question: the preview of the option picked. */
  annotations?: Record<string, { preview?: string; notes?: string }>;
}

/** Whether the tool asks the user questions: AskUserQuestion, whatever its casing or MCP prefix. */
export function isAskUserQuestion(toolName: string): boolean {
  return toolName.replace(/^mcp__.+__/, "").toLowerCase() === ASK_USER_QUESTION.toLowerCase();
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The questions in the tool's input. Tolerant of what it can't read: a question without text is
 * dropped, missing fields get defaults, and anything that isn't a list gives no questions.
 */
export function parseQuestions(input: unknown): AgentQuestion[] {
  const list = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): AgentQuestion[] => {
    if (!raw || typeof raw !== "object") return [];
    const q = raw as Record<string, unknown>;
    const question = str(q.question).trim();
    if (!question) return [];
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((o): QuestionOption[] => {
      const label = str((o as Record<string, unknown> | null)?.label).trim();
      if (!label) return [];
      const preview = str((o as Record<string, unknown>).preview);
      return [{ label, description: str((o as Record<string, unknown>).description), ...(preview && { preview }) }];
    });
    return [
      {
        question,
        header: str(q.header),
        options,
        multiSelect: q.multiSelect === true,
        // Claude always offers "Other"; Codex says per question. With no options, typing is the only way.
        other: q.isOther === false && options.length > 0 ? false : true,
        secret: q.isSecret === true,
      },
    ];
  });
}

/** One line per question, for notifications and the session's status. */
export function questionsSummary(questions: readonly AgentQuestion[]): string {
  return questions.map((q) => q.question).join("\n");
}

/** What the user has picked and typed for one question. */
export interface QuestionDraft {
  picked: string[];
  /** Their own answer; counts only when `otherPicked` (or the question has no options). */
  other: string;
  otherPicked: boolean;
}

export const emptyDraft = (): QuestionDraft => ({ picked: [], other: "", otherPicked: false });

/** The answer a draft gives, or "" while it gives none. */
export function draftAnswer(q: AgentQuestion, d: QuestionDraft): string {
  const own = q.other && (d.otherPicked || !q.options.length) ? d.other.trim() : "";
  // Options in the order the agent gave them, whatever order they were clicked in.
  const picked = q.options.filter((o) => d.picked.includes(o.label)).map((o) => o.label);
  const parts = q.multiSelect ? [...picked, ...(own ? [own] : [])] : own ? [own] : picked.slice(0, 1);
  return parts.join(", ");
}

/** The answers, once every question has one; null until then. */
export function buildAnswers(questions: readonly AgentQuestion[], drafts: readonly QuestionDraft[]): QuestionAnswers | null {
  const answers: Record<string, string> = {};
  const annotations: Record<string, { preview: string }> = {};
  for (const [i, q] of questions.entries()) {
    const d = drafts[i] ?? emptyDraft();
    const answer = draftAnswer(q, d);
    if (!answer) return null;
    answers[q.question] = answer;
    const preview = d.otherPicked && !q.multiSelect ? undefined : q.options.find((o) => d.picked.includes(o.label) && o.preview)?.preview;
    if (preview) annotations[q.question] = { preview };
  }
  return { answers, ...(Object.keys(annotations).length && { annotations }) };
}

/** Answers as a QuestionAnswers, or null when they aren't one (from the renderer, so not trusted). */
export function readAnswers(value: unknown): QuestionAnswers | null {
  const v = value as { answers?: unknown; annotations?: unknown } | null;
  if (!v || typeof v.answers !== "object" || v.answers === null) return null;
  const answers: Record<string, string> = {};
  for (const [k, a] of Object.entries(v.answers)) if (typeof a === "string") answers[k] = a;
  const annotations: NonNullable<QuestionAnswers["annotations"]> = {};
  if (v.annotations && typeof v.annotations === "object") {
    for (const [k, a] of Object.entries(v.annotations as Record<string, unknown>)) {
      const r = a as Record<string, unknown> | null;
      const preview = typeof r?.preview === "string" ? r.preview : undefined;
      const notes = typeof r?.notes === "string" ? r.notes : undefined;
      if (preview || notes) annotations[k] = { ...(preview && { preview }), ...(notes && { notes }) };
    }
  }
  return { answers, ...(Object.keys(annotations).length && { annotations }) };
}
