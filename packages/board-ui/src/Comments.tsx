import { useEffect, useRef, useState } from "react";
import { Bot, Pencil, Trash2, UserRound } from "lucide-react";
import { unreadComments } from "@kban/shared/reducer";
import { LIMITS, type Card, type Comment, type Op } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { AssigneeInput } from "./AssigneeInput";
import { commentNameSuggestions } from "./lib/assignees";
import { useCommentName } from "./lib/comment-name";
import { useReadOnly } from "./lib/readonly";
import { Markdown } from "./Markdown";
import { timeAgo, useAutosize } from "./ui";

/** Who wrote a comment, for display. */
export const commentAuthor = (c: Comment) => c.author || (c.by === "agent" ? "Agent" : "Someone");

/**
 * A card's comment thread, oldest first, with a box to add one. Opening it marks agents' comments
 * as read by a person; the ones that were unread keep a "new" mark while the card stays open.
 */
export function CardComments({
  card,
  cards,
  dispatch,
}: {
  card: Card;
  /** Every card in the project, for suggesting names to sign comments with. */
  cards?: Record<string, Card>;
  dispatch: (op: Op) => void;
}) {
  const readOnly = useReadOnly();
  const comments = card.comments ?? [];
  // Agents' comments that were unread when the card was opened, or that arrived while it's open.
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const unread = unreadComments(card, "user");
  useEffect(() => {
    if (!unread.length || readOnly) return;
    setFresh((prev) => new Set([...prev, ...unread.map((c) => c.id)]));
    dispatch({ type: "readComments", id: card.id, by: "user" });
  }, [card.id, unread.map((c) => c.id).join(), readOnly]);

  return (
    <section className="comments" aria-label="Comments">
      <h3 className="comments-title">
        Comments{comments.length ? <span className="comments-count">{comments.length}</span> : null}
      </h3>
      {comments.length > 0 && (
        <ol className="comment-list">
          {comments.map((c) => (
            <CommentItem
              key={c.id}
              comment={c}
              fresh={fresh.has(c.id)}
              onEdit={readOnly ? undefined : (text) => dispatch({ type: "editComment", id: card.id, commentId: c.id, text })}
              onDelete={readOnly ? undefined : () => dispatch({ type: "deleteComment", id: card.id, commentId: c.id })}
            />
          ))}
        </ol>
      )}
      {!readOnly && (
        <CommentComposer
          cards={cards ?? { [card.id]: card }}
          onSubmit={(text, author) => dispatch({ type: "addComment", id: card.id, comment: { id: newId(), author, by: "user", text } })}
        />
      )}
      {readOnly && !comments.length && <p className="comments-empty">No comments.</p>}
    </section>
  );
}

function CommentItem({
  comment: c,
  fresh,
  onEdit,
  onDelete,
}: {
  comment: Comment;
  fresh: boolean;
  onEdit?: (text: string) => void;
  onDelete?: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  // The text being edited, or null when the comment is just shown.
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(t);
  }, [confirm]);
  const Icon = c.by === "agent" ? Bot : UserRound;
  const unreadByAgent = c.by === "user" && c.readAt === undefined;
  return (
    <li className={`comment${fresh ? " is-fresh" : ""}`} data-by={c.by}>
      <div className="comment-head">
        <span className="comment-avatar" aria-hidden>
          <Icon size={12} />
        </span>
        <span className="comment-author" title="The name the commenter gave. It isn't checked.">
          {commentAuthor(c)}
        </span>
        {c.by === "agent" && <span className="comment-tag">agent</span>}
        <time className="comment-time" dateTime={new Date(c.createdAt).toISOString()} title={new Date(c.createdAt).toLocaleString()}>
          {timeAgo(c.createdAt)}
        </time>
        {c.editedAt !== undefined && (
          <span className="comment-edited" title={`Edited ${new Date(c.editedAt).toLocaleString()}`}>
            edited
          </span>
        )}
        {fresh && <span className="comment-new">new</span>}
        {unreadByAgent && (
          <span className="comment-status" title="No agent has read this yet">
            Not read by an agent
          </span>
        )}
        {draft === null && (onEdit || onDelete) && (
          <span className="comment-tools">
            {onEdit && (
              <button type="button" className="icon-btn comment-tool comment-edit" aria-label="Edit comment" title="Edit comment" onClick={() => setDraft(c.text)}>
                <Pencil size={13} />
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className={`icon-btn comment-tool comment-delete${confirm ? " is-confirm" : ""}`}
                aria-label={confirm ? "Click again to delete the comment" : "Delete comment"}
                title={confirm ? "Click again to delete" : "Delete comment"}
                onClick={() => (confirm ? onDelete() : setConfirm(true))}
              >
                <Trash2 size={13} />
              </button>
            )}
          </span>
        )}
      </div>
      {draft !== null && onEdit ? (
        <CommentEditor
          text={draft}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onSave={() => {
            const text = draft.trim();
            if (!text) return;
            if (text !== c.text) onEdit(text);
            setDraft(null);
          }}
        />
      ) : (
        // Rendered through renderMarkdown, which sanitises the HTML.
        <Markdown source={c.text} className="comment-body" />
      )}
    </li>
  );
}

/** A comment's text being edited in place: Save (or ⌘/Ctrl+Enter) keeps it, Cancel (or Escape) drops the change. */
function CommentEditor({ text, onChange, onSave, onCancel }: { text: string; onChange: (text: string) => void; onSave: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutosize(ref, text);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <form
      className="comment-editor"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <textarea
        ref={ref}
        rows={2}
        className="comment-input"
        aria-label="Edit comment"
        maxLength={LIMITS.comment}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSave();
          } else if (e.key === "Escape") {
            // Cancels the edit, not the card dialog around it.
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="comment-actions">
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-sm btn-primary" disabled={!text.trim()}>
          Save
        </button>
      </div>
    </form>
  );
}

function CommentComposer({ cards, onSubmit }: { cards: Record<string, Card>; onSubmit: (text: string, author: string) => void }) {
  const [text, setText] = useState("");
  const { name, setName } = useCommentName();
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutosize(ref, text);
  const submit = () => {
    if (!text.trim()) return;
    onSubmit(text.trim(), name.trim().slice(0, LIMITS.assignee));
    setText("");
  };
  return (
    <form
      className="comment-composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={ref}
        rows={2}
        className="comment-input"
        placeholder="Add a comment… Agents working on this card read it."
        aria-label="New comment"
        maxLength={LIMITS.comment}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="comment-actions">
        {/* The people assigned or commenting in the project, or any new name. Saved when it's picked or the field loses focus. */}
        <AssigneeInput
          className="comment-name"
          value={name}
          cards={cards}
          suggest={commentNameSuggestions}
          onCommit={(next) => setName(next.slice(0, LIMITS.assignee))}
          placeholder="Your name"
          ariaLabel="Your name"
          clearLabel="Clear name"
        />
        <button type="submit" className="btn btn-sm btn-primary" disabled={!text.trim()}>
          Comment
        </button>
      </div>
    </form>
  );
}
