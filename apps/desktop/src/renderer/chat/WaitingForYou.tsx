import { useEffect, useId, useRef, useState } from "react";
import { MessageCircleQuestionMark, ShieldQuestionMark } from "lucide-react";
import { ChatMarkdown } from "./ChatMarkdown";
import type { Approval } from "../../ipc/contract";
import { buildAnswers, emptyDraft, type AgentQuestion, type QuestionAnswers, type QuestionDraft } from "../../ipc/questions";
import type { Waiting } from "./model";

export interface ApprovalAnswer {
  allow: boolean;
  /** Why not, when denying. */
  reason?: string;
  /** Allow calls like it for the rest of the session too. */
  always?: boolean;
}

/**
 * What the agent is waiting on the user for, pinned above the composer so it can't scroll away:
 * the oldest item, with its controls, and how many more are queued behind it. A question is answered
 * in the composer under it, which `answerId` describes. Questions the agent asks with AskUserQuestion
 * come as an approval with `questions`, and are answered here by picking options or typing.
 *
 * When a new item comes up, focus moves to it (for a question, to the composer through
 * `onFocusAnswer`), unless the user is busy somewhere else: in another pane, or typing in the chat.
 */
export function WaitingForYou({
  items,
  answerId,
  onRespond,
  onAnswer,
  onFocusAnswer,
}: {
  items: readonly Waiting[];
  /** The id the question's text gets, for the composer's aria-describedby. */
  answerId: string;
  onRespond: (approval: Approval, answer: ApprovalAnswer) => void;
  /** The user answered an approval's `questions`. */
  onAnswer: (approval: Approval, answers: QuestionAnswers) => void;
  onFocusAnswer: () => void;
}) {
  const box = useRef<HTMLElement>(null);
  const head = items[0];

  useEffect(() => {
    if (!head || !box.current || !mayTakeFocus(box.current)) return;
    if (head.kind === "question") onFocusAnswer();
    else if (head.approval.questions) (box.current.querySelector<HTMLElement>(".chat-question input") ?? box.current.querySelector<HTMLElement>(".chat-waiting-item"))?.focus();
    else box.current.querySelector<HTMLElement>(".chat-waiting-item")?.focus();
    // Only a new item at the front moves focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [head?.key]);

  if (!head) return null;
  return (
    <section className="chat-waiting" ref={box} aria-label="Waiting for you">
      <header className="chat-waiting-head">
        <strong>Waiting for you</strong>
        {items.length > 1 && (
          <span className="chat-waiting-count" aria-label={`${items.length - 1} more waiting after this`}>
            1 of {items.length}
          </span>
        )}
      </header>
      {head.kind === "approval" && head.approval.questions ? (
        <QuestionsPrompt
          key={head.key}
          questions={head.approval.questions}
          onAnswer={(answers) => onAnswer(head.approval, answers)}
          onSkip={() => onRespond(head.approval, { allow: false, reason: "The user skipped the questions without answering." })}
        />
      ) : head.kind === "approval" ? (
        <ApprovalPrompt key={head.key} approval={head.approval} onRespond={(answer) => onRespond(head.approval, answer)} />
      ) : (
        <QuestionPrompt key={head.key} question={head.question} answerId={answerId} />
      )}
    </section>
  );
}

/**
 * Whether a new item may take focus: when nothing has it, or the chat has it and the user isn't
 * typing something of their own there.
 */
export function mayTakeFocus(box: HTMLElement): boolean {
  const active = box.ownerDocument.activeElement;
  if (!active || active === box.ownerDocument.body) return true;
  const panel = box.closest(".chat") ?? box.parentElement;
  if (!panel?.contains(active)) return false;
  if (box.contains(active)) return true;
  const typing = (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && active.value.trim() !== "";
  return !typing;
}

function ApprovalPrompt({ approval, onRespond }: { approval: Approval; onRespond: (answer: ApprovalAnswer) => void }) {
  const [reason, setReason] = useState("");
  const title = useId();
  const summary = useId();
  const deny = () => onRespond({ allow: false, ...(reason.trim() && { reason: reason.trim() }) });
  return (
    <div className="chat-waiting-item" tabIndex={-1} role="alertdialog" aria-labelledby={title} aria-describedby={summary}>
      <strong id={title} className="chat-waiting-title">
        <ShieldQuestionMark size={13} aria-hidden />
        Allow {approval.toolName}?
      </strong>
      <pre id={summary} className="chat-output chat-waiting-summary">
        {approval.summary}
      </pre>
      <input
        className="chat-approval-reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            deny();
          }
        }}
        placeholder="Reason, if you say no (optional)"
        aria-label="Reason for denying (optional)"
      />
      <div className="chat-approval-actions">
        <button type="button" className="btn btn-sm" onClick={deny}>
          Deny
        </button>
        {approval.canAlwaysAllow && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onRespond({ allow: true, always: true })}
            title="Allow this, and don't ask again for calls like it in this session"
          >
            Always allow
          </button>
        )}
        <button type="button" className="btn btn-primary btn-sm" onClick={() => onRespond({ allow: true })}>
          Allow
        </button>
      </div>
    </div>
  );
}

function QuestionPrompt({ question, answerId }: { question: string; answerId: string }) {
  const title = useId();
  return (
    <div className="chat-waiting-item" tabIndex={-1} role="group" aria-labelledby={title} aria-describedby={answerId}>
      <strong id={title} className="chat-waiting-title">
        <MessageCircleQuestionMark size={13} aria-hidden />
        The agent asks
      </strong>
      <div id={answerId} className="chat-waiting-question">
        <ChatMarkdown source={question} />
      </div>
      <p className="chat-waiting-hint">Answer below. It goes to the agent as its next message.</p>
    </div>
  );
}

/**
 * The agent's multiple-choice questions (AskUserQuestion): for each, its options as radio buttons
 * (checkboxes when several may be picked), an "Other" field for the user's own answer, and the
 * picked option's preview. The answers go back once every question has one; Skip tells the agent
 * the user didn't answer.
 */
function QuestionsPrompt({
  questions,
  onAnswer,
  onSkip,
}: {
  questions: readonly AgentQuestion[];
  onAnswer: (answers: QuestionAnswers) => void;
  onSkip: () => void;
}) {
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => questions.map(emptyDraft));
  const title = useId();
  const answers = buildAnswers(questions, drafts);
  const update = (i: number, next: (d: QuestionDraft) => QuestionDraft) => setDrafts((all) => all.map((d, j) => (j === i ? next(d) : d)));
  const submit = () => {
    if (answers) onAnswer(answers);
  };
  return (
    <div
      className="chat-waiting-item chat-questions"
      tabIndex={-1}
      role="dialog"
      aria-labelledby={title}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
          e.preventDefault();
          submit();
        }
      }}
    >
      <strong id={title} className="chat-waiting-title">
        <MessageCircleQuestionMark size={13} aria-hidden />
        {questions.length === 1 ? "The agent asks" : `The agent asks ${questions.length} questions`}
      </strong>
      {questions.length ? (
        questions.map((q, i) => <QuestionField key={`${i}:${q.question}`} question={q} draft={drafts[i] ?? emptyDraft()} onChange={(next) => update(i, next)} onSubmit={submit} />)
      ) : (
        <p className="chat-waiting-hint">The app couldn't read the agent's questions. Skip them and answer in the chat.</p>
      )}
      <div className="chat-approval-actions">
        <button type="button" className="btn btn-sm" onClick={onSkip}>
          Skip
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={!answers} onClick={submit} title={answers ? undefined : "Answer every question first"}>
          Answer
        </button>
      </div>
    </div>
  );
}

function QuestionField({
  question: q,
  draft,
  onChange,
  onSubmit,
}: {
  question: AgentQuestion;
  draft: QuestionDraft;
  onChange: (next: (d: QuestionDraft) => QuestionDraft) => void;
  onSubmit: () => void;
}) {
  const name = useId();
  const text = useId();
  const type = q.multiSelect ? "checkbox" : "radio";
  const pick = (label: string, on: boolean) =>
    onChange((d) =>
      q.multiSelect
        ? { ...d, picked: on ? [...d.picked.filter((l) => l !== label), label] : d.picked.filter((l) => l !== label) }
        : { ...d, picked: on ? [label] : [], otherPicked: on ? false : d.otherPicked },
    );
  const pickOther = (on: boolean) => onChange((d) => (q.multiSelect ? { ...d, otherPicked: on } : { ...d, otherPicked: on, picked: on ? [] : d.picked }));
  const preview = draft.otherPicked && !q.multiSelect ? undefined : q.options.find((o) => draft.picked.includes(o.label) && o.preview)?.preview;
  const onlyText = !q.options.length;
  return (
    <fieldset className="chat-question">
      <legend className="chat-question-text">
        {q.header && <span className="chat-question-header">{q.header}</span>}
        <ChatMarkdown source={q.question} />
      </legend>
      {q.multiSelect && <span className="chat-waiting-hint">Pick any that apply.</span>}
      {q.options.map((o) => (
        <label key={o.label} className={`chat-question-option${draft.picked.includes(o.label) ? " is-picked" : ""}`}>
          <input type={type} name={name} checked={draft.picked.includes(o.label)} onChange={(e) => pick(o.label, e.target.checked)} />
          <span>
            <span className="chat-question-label">{o.label}</span>
            {o.description && <span className="chat-question-description">{o.description}</span>}
          </span>
        </label>
      ))}
      {q.other && (
        <div className={`chat-question-option chat-question-other${draft.otherPicked ? " is-picked" : ""}`}>
          {!onlyText && (
            <input type={type} name={name} checked={draft.otherPicked} onChange={(e) => pickOther(e.target.checked)} aria-label="Other" aria-controls={text} />
          )}
          <input
            id={text}
            className="chat-approval-reason"
            type={q.secret ? "password" : "text"}
            value={draft.other}
            placeholder={onlyText ? "Your answer" : "Other…"}
            aria-label={onlyText ? `Answer: ${q.question}` : `Other answer: ${q.question}`}
            onChange={(e) => {
              const value = e.target.value;
              // Typing an answer of their own picks "Other".
              onChange((d) => ({ ...d, other: value, otherPicked: value.trim() !== "" || (q.multiSelect && d.otherPicked), ...(!q.multiSelect && value.trim() && { picked: [] }) }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSubmit();
              }
            }}
          />
        </div>
      )}
      {preview && <pre className="chat-output chat-question-preview">{preview}</pre>}
    </fieldset>
  );
}
