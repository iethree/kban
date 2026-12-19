import { useEffect, useRef, useState, type ReactNode } from "react";
import { Trash2, X } from "lucide-react";
import { LIMITS, PRIORITIES, SIZES, type Card, type CardFields, type Column, type Op } from "@kban/shared/types";
import { useReadOnly } from "./lib/readonly";
import { rovingItem, useRovingFocus } from "./lib/useRovingFocus";
import { useRemoteDraft } from "./lib/useRemoteDraft";
import { AssigneeInput } from "./AssigneeInput";
import { CardComments } from "./Comments";
import { LabelsField } from "./Labels";
import { MarkdownField } from "./Markdown";
import { Modal, PRIORITY_LABEL, PriorityIcon, timeAgo, useAutosize } from "./ui";

export function CardModal({
  card,
  column,
  columns,
  cards,
  labelColors,
  dispatch,
  onClose,
  actions,
  contained = false,
}: {
  /** Centre in the nearest positioned ancestor and dim only that, e.g. the desktop app's board pane. */
  contained?: boolean;
  /** Extra controls at the top of the side panel, e.g. the desktop app's agent buttons. */
  actions?: ReactNode;
  card: Card;
  column: Column;
  columns: Column[];
  /** Every card in the project, for suggesting assignees. */
  cards: Record<string, Card>;
  /** The project's picked label colours (Doc.labelColors). */
  labelColors?: Record<string, string>;
  dispatch: (op: Op) => void;
  onClose: () => void;
}) {
  const readOnly = useReadOnly();
  const update = (patch: Partial<CardFields>) => dispatch({ type: "updateCard", id: card.id, patch });
  const title = useRemoteDraft(card.title, (title) => update({ title }));
  const titleRef = useRef<HTMLTextAreaElement>(null);
  useAutosize(titleRef, title.value);

  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!confirmDelete) return;
    const t = setTimeout(() => setConfirmDelete(false), 3000);
    return () => clearTimeout(t);
  }, [confirmDelete]);

  return (
    <Modal open onClose={onClose} className="card-modal" contained={contained}>
      <div className="modal-panel">
        <button type="button" className="icon-btn card-modal-close" aria-label="Close" onClick={onClose}>
          <X size={16} />
        </button>

        <div className="card-modal-body">
          <div className="card-modal-main">
            <textarea
              ref={titleRef}
              rows={1}
              className="card-modal-title"
              placeholder="Card title"
              aria-label="Card title"
              maxLength={LIMITS.title}
              readOnly={readOnly}
              autoFocus={!card.title && !readOnly}
              {...title}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            />
            <MarkdownField
              value={card.description}
              onCommit={(description) => update({ description })}
              placeholder="Add a description…"
              ariaLabel="Description"
              maxLength={LIMITS.description}
              className="card-modal-desc"
            />
            <CardComments card={card} cards={cards} dispatch={dispatch} />
          </div>

          <aside className="card-modal-side">
            {actions}
            <div className="side-field">
              <span className="side-label">Status</span>
              <select
                className="select"
                value={column.id}
                aria-label="Status"
                disabled={readOnly}
                onChange={(e) => dispatch({ type: "moveCard", id: card.id, columnId: e.target.value, index: 0 })}
              >
                {columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name || "Untitled"}
                  </option>
                ))}
              </select>
            </div>

            <div className="side-field">
              <span className="side-label">Priority</span>
              <RadioGroup className="segmented segmented-priority" label="Priority">
                {PRIORITIES.map((p) => (
                  <button
                    {...rovingItem}
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={card.priority === p}
                    aria-label={PRIORITY_LABEL[p]}
                    data-tooltip={PRIORITY_LABEL[p]}
                    className={card.priority === p ? "is-active" : ""}
                    disabled={readOnly}
                    onClick={() => update({ priority: p })}
                  >
                    <PriorityIcon priority={p} />
                  </button>
                ))}
              </RadioGroup>
            </div>

            <div className="side-field">
              <label className="side-label" htmlFor="card-assignee">
                Assignee
              </label>
              {readOnly ? (
                <span id="card-assignee" className="side-value">
                  {card.assignee || "Nobody"}
                </span>
              ) : (
                <AssigneeInput
                  id="card-assignee"
                  value={card.assignee}
                  cards={cards}
                  onCommit={(assignee) => update({ assignee })}
                />
              )}
            </div>

            <div className="side-field">
              <label className="side-label" htmlFor="card-labels">
                Labels
              </label>
              <LabelsField
                id="card-labels"
                labels={card.labels ?? []}
                cards={cards}
                colors={labelColors}
                readOnly={readOnly}
                onChange={(labels) => update({ labels })}
                onColor={(name, color) => dispatch({ type: "setLabelColor", name, color })}
              />
            </div>

            <div className="side-field">
              <span className="side-label">Size</span>
              <RadioGroup className="segmented segmented-size" label="Size">
                {SIZES.map((s) => (
                  <button
                    {...rovingItem}
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={card.size === s}
                    aria-label={s === "none" ? "No size" : s.toUpperCase()}
                    data-tooltip={s === "none" ? "No size" : undefined}
                    className={`mono${card.size === s ? " is-active" : ""}`}
                    disabled={readOnly}
                    onClick={() => update({ size: s })}
                  >
                    {s === "none" ? "–" : s.toUpperCase()}
                  </button>
                ))}
              </RadioGroup>
            </div>

            <div className="side-footer">
              <div className="side-meta">
                <span>
                  Card #{card.number} · Created {timeAgo(card.createdAt)}
                </span>
                {card.updatedAt - card.createdAt > 1000 && <span>Updated {timeAgo(card.updatedAt)}</span>}
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className={`btn btn-sm side-delete ${confirmDelete ? "btn-danger" : "btn-ghost"}`}
                  onClick={() => {
                    if (!confirmDelete) return setConfirmDelete(true);
                    dispatch({ type: "deleteCard", id: card.id });
                    onClose();
                  }}
                >
                  <Trash2 size={14} />
                  {confirmDelete ? "Click to confirm" : "Delete card"}
                </button>
              )}
            </div>
          </aside>
        </div>
      </div>
    </Modal>
  );
}

/** A row of radio buttons: one tab stop, on the checked one; arrows pick the next or previous. */
function RadioGroup({ className, label, children }: { className: string; label: string; children: ReactNode }) {
  const navigation = useRovingFocus("horizontal", { activate: true, initial: '[aria-checked="true"]' });
  return (
    <div {...navigation} className={className} role="radiogroup" aria-label={label}>
      {children}
    </div>
  );
}
