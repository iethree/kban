import { memo, useContext, type CSSProperties } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlignLeft, MessageSquare } from "lucide-react";
import { unreadComments } from "@kban/shared/reducer";
import type { Card } from "@kban/shared/types";
import { rovingItem } from "./lib/useRovingFocus";
import { CardLabels } from "./Labels";
import { CardProjectContext, CardRunBadge, PRIORITY_LABEL, PriorityIcon } from "./ui";

type LabelColors = Record<string, string> | undefined;

export const CardBody = memo(function CardBody({ card, labelColors }: { card: Card; labelColors: LabelColors }) {
  const project = useContext(CardProjectContext).get(card.id);
  return (
    <>
      <div className="card-head">
        <div className={`card-title${card.title ? "" : " is-empty"}`}>{card.title || "Untitled"}</div>
        <CardRunBadge card={card} />
      </div>
      <CardLabels labels={card.labels} colors={project ? project.labelColors : labelColors} />
      <div className="card-meta">
        {project && (
          <span className="card-project" style={{ "--project": project.color } as CSSProperties} title={`Project: ${project.title}`}>
            <span className="card-project-dot" aria-hidden />
            <span className="card-project-name">{project.title || "Untitled project"}</span>
          </span>
        )}
        <span className="card-number">#{card.number}</span>
        {card.priority !== "none" && (
          <span
            className={`card-priority priority-${card.priority}`}
            title={`Priority: ${PRIORITY_LABEL[card.priority]}`}
          >
            <PriorityIcon priority={card.priority} />
            {PRIORITY_LABEL[card.priority]}
          </span>
        )}
        {card.description && (
          <span className="card-has-desc" title="Has description">
            <AlignLeft size={13} />
          </span>
        )}
        <CommentCount card={card} />
        <span className="card-meta-end">
          {card.assignee && (
            <span className="card-assignee" title={`Claimed by ${card.assignee}`}>
              <span className="avatar" aria-hidden>
                {card.assignee[0]!.toUpperCase()}
              </span>
              <span className="card-assignee-name">{card.assignee}</span>
            </span>
          )}
          {card.size !== "none" && (
            <span className="size-badge" title={`Size: ${card.size.toUpperCase()}`}>
              {card.size.toUpperCase()}
            </span>
          )}
        </span>
      </div>
    </>
  );
});

/** How many comments a card has, marked when an agent wrote some that nobody has read yet. */
export function CommentCount({ card }: { card: Card }) {
  const total = card.comments?.length ?? 0;
  if (!total) return null;
  const unread = unreadComments(card, "user").length;
  const title = `${total} comment${total === 1 ? "" : "s"}${unread ? `, ${unread} unread from agents` : ""}`;
  return (
    <span className={`card-comments${unread ? " is-unread" : ""}`} title={title} aria-label={title}>
      <MessageSquare size={12} />
      {total}
    </span>
  );
}

export function SortableCard({ card, labelColors, onOpen }: { card: Card; labelColors: LabelColors; onOpen: (id: string) => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: card.id });
  const project = useContext(CardProjectContext).get(card.id);
  const label = card.title || "Untitled card";

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`card${isDragging ? " is-placeholder" : ""}`}
      {...attributes}
      {...listeners}
      {...rovingItem}
      aria-roledescription="Draggable card"
      aria-label={project ? `${label}, #${card.number} in ${project.title || "Untitled project"}` : label}
      data-card-id={card.id}
      onClick={() => onOpen(card.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !isDragging) {
          e.preventDefault();
          onOpen(card.id);
          return;
        }
        listeners?.onKeyDown?.(e);
      }}
    >
      <CardBody card={card} labelColors={labelColors} />
    </div>
  );
}

export function CardOverlay({ card, labelColors }: { card: Card; labelColors: LabelColors }) {
  return (
    <div className="card is-overlay">
      <CardBody card={card} labelColors={labelColors} />
    </div>
  );
}
