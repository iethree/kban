import { useState } from "react";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { Plus } from "lucide-react";
import { LIMITS, type Doc, type Op } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { useRovingFocus } from "./lib/useRovingFocus";
import { useCollapsed } from "./lib/collapsed";
import { useReadOnly } from "./lib/readonly";
import { DROP_ANIMATION, useCardDnd } from "./lib/useCardDnd";
import { CardOverlay } from "./Card";
import { BoardColumn } from "./Column";

export function BoardView({
  projectId,
  doc,
  dispatch,
  onOpenCard,
  fixedColumns = false,
}: {
  projectId: string;
  doc: Doc;
  dispatch: (op: Op) => void;
  onOpenCard: (id: string) => void;
  /** The columns can't be added, renamed, moved, re-iconed or deleted here, e.g. on a board merged from several projects. */
  fixedColumns?: boolean;
}) {
  const { items, activeCard, contextProps } = useCardDnd(doc, dispatch);
  const navigation = useRovingFocus("columns", { disabled: !!activeCard, initial: "[data-card-id]" });
  const readOnly = useReadOnly();
  // Which columns are collapsed, remembered per project in this browser (not shared on the board).
  const [collapsed, toggleCollapsed] = useCollapsed(`kanban.collapsedColumns.${projectId}`);

  return (
    <DndContext {...contextProps}>
      <div className="board" {...navigation}>
        {doc.columns.map((column, i) => (
          <BoardColumn
            key={column.id}
            column={column}
            cardIds={items[column.id] ?? column.cardIds}
            cards={doc.cards}
            labelColors={doc.labelColors}
            index={i}
            columnCount={doc.columns.length}
            collapsed={collapsed.has(column.id)}
            onToggleCollapsed={toggleCollapsed}
            dispatch={dispatch}
            onOpenCard={onOpenCard}
            fixed={fixedColumns}
          />
        ))}
        {!readOnly && !fixedColumns && (
          <AddColumn
            disabled={doc.columns.length >= LIMITS.columns}
            onAdd={(name) => dispatch({ type: "addColumn", id: newId(), name })}
          />
        )}
      </div>
      <DragOverlay dropAnimation={DROP_ANIMATION}>{activeCard ? <CardOverlay card={activeCard} labelColors={doc.labelColors} /> : null}</DragOverlay>
    </DndContext>
  );
}

export function AddColumn({ onAdd, disabled }: { onAdd: (name: string) => void; disabled: boolean }) {
  const [value, setValue] = useState<string | null>(null);
  if (value === null) {
    return (
      <button
        type="button"
        className="add-column"
        aria-label="Add column"
        title="Add column"
        onClick={() => setValue("")}
        disabled={disabled}
      >
        <Plus size={15} />
      </button>
    );
  }
  const submit = () => {
    if (value.trim()) onAdd(value.trim());
    setValue(null);
  };
  return (
    <div className="add-column is-editing">
      <input
        autoFocus
        value={value}
        maxLength={LIMITS.name}
        placeholder="Column name"
        aria-label="New column name"
        onChange={(e) => setValue(e.target.value)}
        onBlur={submit}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
          if (e.key === "Escape") setValue(null);
        }}
      />
    </div>
  );
}
export function BoardSkeleton({ still = false }: { still?: boolean }) {
  return (
    <div className={`board skeleton${still ? " still" : ""}`} aria-hidden>
      {[3, 2, 1].map((n, i) => (
        <div key={i} className="column">
          <div className="skeleton-line" style={{ width: 90 }} />
          {Array.from({ length: n }, (_, j) => (
            <div key={j} className="skeleton-card" />
          ))}
        </div>
      ))}
    </div>
  );
}
