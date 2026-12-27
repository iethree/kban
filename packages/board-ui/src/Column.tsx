import { memo, useEffect, useRef, useState } from "react";
import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { ArrowLeft, ArrowRight, ChevronsLeftRight, ChevronsRightLeft, Ellipsis, Plus, Trash2 } from "lucide-react";
import { COLUMN_ICONS, COLUMN_ICON_LABEL, columnIcon } from "@kban/shared/column-icons";
import { LIMITS, type Card, type Column, type Op } from "@kban/shared/types";
import { newId } from "@kban/shared/validate";
import { rovingItem } from "./lib/useRovingFocus";
import { useReadOnly } from "./lib/readonly";
import { useConfirm } from "./platform";
import { SortableCard } from "./Card";
import { EditableText, Menu, MenuItem, MenuSeparator, StatusIcon, useAutosize } from "./ui";

interface Props {
  column: Column;
  cardIds: string[];
  cards: Record<string, Card>;
  labelColors: Record<string, string> | undefined;
  index: number;
  columnCount: number;
  /** Shrunk to a narrow strip showing only its icon, name and card count. */
  collapsed: boolean;
  onToggleCollapsed: (columnId: string, open?: boolean) => void;
  dispatch: (op: Op) => void;
  onOpenCard: (id: string) => void;
  /** Cards can be added and moved, but the column itself can't be changed (see BoardView's fixedColumns). */
  fixed?: boolean;
}

export const BoardColumn = memo(function BoardColumn({
  column,
  cardIds,
  cards,
  labelColors,
  index,
  columnCount,
  collapsed,
  onToggleCollapsed,
  dispatch,
  onOpenCard,
  fixed = false,
}: Props) {
  // The whole column accepts drops, so cards can be dragged onto a collapsed one.
  const { setNodeRef, isOver } = useDroppable({ id: column.id });
  const [composing, setComposing] = useState(false);
  const readOnly = useReadOnly();
  const confirm = useConfirm();
  const visible = cardIds.filter((id) => cards[id]);
  const name = column.name || "Untitled";

  // The toggle button swaps between the two layouts, so keep focus on it when it's used.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const toggleCollapsed = (open: boolean) => {
    refocus.current = true;
    onToggleCollapsed(column.id, open);
  };
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    toggleRef.current?.focus();
  }, [collapsed]);

  if (collapsed) {
    return (
      <section ref={setNodeRef} className={`column is-collapsed${isOver ? " is-over" : ""}`} aria-label={name} data-column-id={column.id} data-roving-group>
        <button
          type="button"
          ref={toggleRef}
          {...rovingItem}
          className="column-expand"
          aria-expanded={false}
          title={`Expand ${name}`}
          onClick={() => toggleCollapsed(true)}
        >
          <ChevronsLeftRight size={15} className="column-expand-chevron" aria-hidden />
          <StatusIcon icon={columnIcon(column)} />
          <span className="column-count">{visible.length}</span>
          <span className="column-name">{name}</span>
        </button>
      </section>
    );
  }

  return (
    <section ref={setNodeRef} className={`column${isOver ? " is-over" : ""}`} aria-label={name} data-column-id={column.id} data-roving-group>
      <header className="column-header">
        {readOnly || fixed ? (
          <span className="column-icon-btn is-static" title={COLUMN_ICON_LABEL[columnIcon(column)]}>
            <StatusIcon icon={columnIcon(column)} />
          </span>
        ) : (
          <ColumnIconMenu column={column} dispatch={dispatch} />
        )}
        {fixed ? (
          <span className="column-name">{name}</span>
        ) : (
          <EditableText
            value={column.name}
            placeholder="Untitled"
            ariaLabel={`Rename column ${column.name}`}
            className="column-name"
            maxLength={LIMITS.name}
            onCommit={(name) => dispatch({ type: "renameColumn", id: column.id, name: name || column.name })}
          />
        )}
        <span className="column-count">{visible.length}</span>
        <div className="column-actions">
          {!readOnly && (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Add card to ${column.name}`}
              title="Add card"
              onClick={() => setComposing(true)}
            >
              <Plus size={15} />
            </button>
          )}
          <button
            type="button"
            ref={toggleRef}
            {...rovingItem}
            className="icon-btn column-collapse"
            aria-expanded
            aria-label={`Collapse ${name}`}
            title="Collapse column"
            onClick={() => toggleCollapsed(false)}
          >
            <ChevronsRightLeft size={15} />
          </button>
          {!readOnly && !fixed && (
            <Menu label="Column options" trigger={<Ellipsis size={15} />}>
              <MenuItem
                icon={<ArrowLeft size={14} />}
                disabled={index === 0}
                onSelect={() => dispatch({ type: "moveColumn", id: column.id, index: index - 1 })}
              >
                Move left
              </MenuItem>
              <MenuItem
                icon={<ArrowRight size={14} />}
                disabled={index === columnCount - 1}
                onSelect={() => dispatch({ type: "moveColumn", id: column.id, index: index + 1 })}
              >
                Move right
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                danger
                icon={<Trash2 size={14} />}
                onSelect={async () => {
                  const n = visible.length;
                  const message = `Delete “${column.name}” and its ${n} card${n === 1 ? "" : "s"}?`;
                  if (n && !(await confirm({ message, detail: "This can't be undone.", confirm: "Delete" }))) return;
                  dispatch({ type: "deleteColumn", id: column.id });
                }}
              >
                Delete column
              </MenuItem>
            </Menu>
          )}
        </div>
      </header>

      <SortableContext items={visible} strategy={verticalListSortingStrategy}>
        <div className="column-cards">
          {visible.map((id) => (
            <SortableCard key={id} card={cards[id]!} labelColors={labelColors} onOpen={onOpenCard} />
          ))}
        </div>
      </SortableContext>

      {readOnly ? null : composing ? (
        <Composer
          onAdd={(title) =>
            dispatch({
              type: "addCard",
              columnId: column.id,
              card: { id: newId(), title, description: "", priority: "none", size: "none", assignee: "" },
            })
          }
          onClose={() => setComposing(false)}
        />
      ) : (
        <button type="button" className="add-card" onClick={() => setComposing(true)}>
          <Plus size={14} />
          Add card
        </button>
      )}
    </section>
  );
});

/** The column's status icon, which opens a picker; "Automatic" hands it back to the name rules and the model. */
export function ColumnIconMenu({ column, dispatch }: { column: Column; dispatch: (op: Op) => void }) {
  const current = columnIcon(column);
  const auto = !column.icon;
  return (
    <Menu
      label={`Icon for ${column.name || "column"}: ${COLUMN_ICON_LABEL[current]}${auto ? " (automatic)" : ""}`}
      trigger={<StatusIcon icon={current} />}
      align="start"
      triggerClassName="column-icon-btn"
    >
      <MenuItem checked={auto} icon={<StatusIcon icon={columnIcon({ ...column, icon: undefined })} />} onSelect={() => dispatch({ type: "setColumnIcon", id: column.id, icon: null })}>
        Automatic
      </MenuItem>
      <MenuSeparator />
      {COLUMN_ICONS.map((icon) => (
        <MenuItem
          key={icon}
          checked={!auto && column.icon === icon}
          icon={<StatusIcon icon={icon} />}
          onSelect={() => dispatch({ type: "setColumnIcon", id: column.id, icon })}
        >
          {COLUMN_ICON_LABEL[icon]}
        </MenuItem>
      ))}
    </Menu>
  );
}

export function Composer({ onAdd, onClose }: { onAdd: (title: string) => void; onClose: () => void }) {
  const [value, setValue] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const cancelled = useRef(false);
  useAutosize(ref, value);

  const submit = () => {
    const title = value.trim();
    if (title) onAdd(title);
    setValue("");
    return !!title;
  };

  return (
    <div className="composer">
      <textarea
        ref={ref}
        autoFocus
        rows={1}
        value={value}
        maxLength={LIMITS.title}
        placeholder="Card title"
        aria-label="New card title"
        onChange={(e) => setValue(e.target.value.replace(/\n/g, " "))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            cancelled.current = true;
            onClose();
          }
        }}
        onBlur={() => {
          if (cancelled.current) return;
          submit();
          onClose();
        }}
      />
      <div className="composer-hint">
        <kbd>Enter</kbd> to add · <kbd>Esc</kbd> to close
      </div>
    </div>
  );
}
