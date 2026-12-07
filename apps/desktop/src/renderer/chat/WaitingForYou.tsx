import { useEffect, useId, useRef, useState } from "react";
import { MessageCircleQuestionMark, ShieldQuestionMark } from "lucide-react";
import { Markdown } from "@kban/board-ui/Markdown";
import type { Approval } from "../../ipc/contract";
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
 * in the composer under it, which `answerId` describes.
 *
 * When a new item comes up, focus moves to it (for a question, to the composer through
 * `onFocusAnswer`), unless the user is busy somewhere else: in another pane, or typing in the chat.
 */
export function WaitingForYou({
  items,
  answerId,
  onRespond,
  onFocusAnswer,
}: {
  items: readonly Waiting[];
  /** The id the question's text gets, for the composer's aria-describedby. */
  answerId: string;
  onRespond: (approval: Approval, answer: ApprovalAnswer) => void;
  onFocusAnswer: () => void;
}) {
  const box = useRef<HTMLElement>(null);
  const head = items[0];

  useEffect(() => {
    if (!head || !box.current || !mayTakeFocus(box.current)) return;
    if (head.kind === "question") onFocusAnswer();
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
      {head.kind === "approval" ? (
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
        <Markdown source={question} />
      </div>
      <p className="chat-waiting-hint">Answer below. It goes to the agent as its next message.</p>
    </div>
  );
}
