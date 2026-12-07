import { useEffect, useRef, useState } from "react";
import { Bot, Trash2, UserRound } from "lucide-react";
import { unreadComments } from "@kban/shared/reducer";
import { LIMITS, type Card, type Comment, type Op } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { useReadOnly } from "./lib/readonly";
import { Markdown } from "./Markdown";
import { timeAgo, useAutosize } from "./ui";

const NAME_KEY = "kban:comment-name";

function savedName(): string {
  try {
    return globalThis.localStorage?.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveName(name: string) {
  try {
    globalThis.localStorage?.setItem(NAME_KEY, name);
  } catch {}
}

/** Who wrote a comment, for display. */
export const commentAuthor = (c: Comment) => c.author || (c.by === "agent" ? "Agent" : "Someone");

/**
 * A card's comment thread, oldest first, with a box to add one. Opening it marks agents' comments
 * as read by a person; the ones that were unread keep a "new" mark while the card stays open.
 */
export function CardComments({ card, dispatch }: { card: Card; dispatch: (op: Op) => void }) {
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
              onDelete={readOnly ? undefined : () => dispatch({ type: "deleteComment", id: card.id, commentId: c.id })}
            />
          ))}
        </ol>
      )}
      {!readOnly && (
        <CommentComposer
          onSubmit={(text, author) => dispatch({ type: "addComment", id: card.id, comment: { id: newId(), author, by: "user", text } })}
        />
      )}
      {readOnly && !comments.length && <p className="comments-empty">No comments.</p>}
    </section>
  );
}

function CommentItem({ comment: c, fresh, onDelete }: { comment: Comment; fresh: boolean; onDelete?: () => void }) {
  const [confirm, setConfirm] = useState(false);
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
        <span className="comment-author">{commentAuthor(c)}</span>
        {c.by === "agent" && <span className="comment-tag">agent</span>}
        <time className="comment-time" dateTime={new Date(c.createdAt).toISOString()} title={new Date(c.createdAt).toLocaleString()}>
          {timeAgo(c.createdAt)}
        </time>
        {fresh && <span className="comment-new">new</span>}
        {unreadByAgent && (
          <span className="comment-status" title="No agent has read this yet">
            Not read by an agent
          </span>
        )}
        {onDelete && (
          <button
            type="button"
            className={`icon-btn comment-delete${confirm ? " is-confirm" : ""}`}
            aria-label={confirm ? "Click again to delete the comment" : "Delete comment"}
            title={confirm ? "Click again to delete" : "Delete comment"}
            onClick={() => (confirm ? onDelete() : setConfirm(true))}
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
      {/* Rendered through renderMarkdown, which sanitises the HTML. */}
      <Markdown source={c.text} className="comment-body" />
    </li>
  );
}

function CommentComposer({ onSubmit }: { onSubmit: (text: string, author: string) => void }) {
  const [text, setText] = useState("");
  const [name, setName] = useState(savedName);
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutosize(ref, text);
  const submit = () => {
    if (!text.trim()) return;
    const author = name.trim().slice(0, LIMITS.assignee);
    saveName(author);
    onSubmit(text.trim(), author);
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
        <input
          className="text-input comment-name"
          placeholder="Your name"
          aria-label="Your name"
          maxLength={LIMITS.assignee}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => saveName(name.trim())}
        />
        <button type="submit" className="btn btn-sm btn-primary" disabled={!text.trim()}>
          Comment
        </button>
      </div>
    </form>
  );
}
