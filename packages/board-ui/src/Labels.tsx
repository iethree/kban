import { memo, useId, useMemo, useState, type CSSProperties } from "react";
import { Plus, X } from "lucide-react";
import { LABEL_COLORS, LABEL_COLOR_NAMES, labelColor } from "@kban/shared/colors";
import { spellLabels } from "@kban/shared/labels";
import { LIMITS, type Card } from "@kban/shared/types";
import { cleanLabels } from "@kban/shared/validate";
import { labelSuggestions } from "./lib/labels";
import { Menu, MenuSwatches } from "./ui";

type Colors = Record<string, string> | undefined;

const chipStyle = (color: string) => ({ "--label": color }) as CSSProperties;

/** A label as a small tinted pill. */
export function LabelChip({ name, colors }: { name: string; colors: Colors }) {
  return (
    <span className="label-chip" style={chipStyle(labelColor(colors, name))} title={name}>
      <span className="label-dot" aria-hidden />
      <span className="label-name">{name}</span>
    </span>
  );
}

/** A card's labels, for the board and list; nothing when it has none. */
export const CardLabels = memo(function CardLabels({ labels, colors, className = "" }: { labels?: string[]; colors: Colors; className?: string }) {
  if (!labels?.length) return null;
  return (
    <span className={`card-labels ${className}`.trim()} aria-label={`Labels: ${labels.join(", ")}`}>
      {labels.map((l) => (
        <LabelChip key={l} name={l} colors={colors} />
      ))}
    </span>
  );
});

/**
 * The card dialog's labels: each one with a colour menu and a remove button, then a field that
 * adds one, suggesting every label already used in the project (like assignees) and offering to
 * create the typed one when it's new.
 */
export function LabelsField({
  id,
  labels,
  cards,
  colors,
  readOnly,
  onChange,
  onColor,
}: {
  id: string;
  labels: string[];
  /** Every card in the project, for suggesting labels. */
  cards: Record<string, Card>;
  colors: Colors;
  readOnly: boolean;
  onChange: (labels: string[]) => void;
  onColor: (name: string, color: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = useId();

  const typed = draft.trim().replace(/\s+/g, " ");
  const suggestions = useMemo(() => labelSuggestions(cards, typed, labels), [cards, typed, labels]);
  // Offer to create the typed label unless the project (or this card) already has it, in any case.
  const exists =
    !typed ||
    labels.some((l) => l.toLowerCase() === typed.toLowerCase()) ||
    spellLabels(cards, [typed])[0] !== typed ||
    suggestions.some((s) => s.name.toLowerCase() === typed.toLowerCase());
  const options = exists ? suggestions.map((s) => ({ ...s, isNew: false })) : [...suggestions.map((s) => ({ ...s, isNew: false })), { name: typed, count: 0, isNew: true }];
  const full = labels.length >= LIMITS.labelsPerCard;
  const showList = open && options.length > 0 && !full;

  const set = (next: string[]) => {
    const clean = cleanLabels(spellLabels(cards, next)) ?? [];
    if (clean.length !== labels.length || clean.some((l, i) => l !== labels[i])) onChange(clean);
  };

  const add = (name: string) => {
    if (name.trim()) set([...labels, name]);
    setDraft("");
    setActive(-1);
  };

  if (readOnly) {
    return labels.length ? (
      <div id={id} className="labels-field">
        <CardLabels labels={labels} colors={colors} />
      </div>
    ) : (
      <span id={id} className="side-value">
        None
      </span>
    );
  }

  return (
    <div className="labels-field">
      {labels.length > 0 && (
        <ul className="labels-list" aria-label="Labels on this card">
          {labels.map((name) => {
            const color = labelColor(colors, name);
            return (
              <li key={name} className="label-chip is-editable" style={chipStyle(color)}>
                <Menu label={`Colour of ${name}`} align="start" triggerClassName="label-color-btn" trigger={<span className="label-dot" aria-hidden />}>
                  <MenuSwatches
                    label={`Colour of “${name}” on every card`}
                    colors={LABEL_COLORS}
                    names={LABEL_COLOR_NAMES}
                    value={color}
                    onSelect={(c) => onColor(name, c)}
                  />
                </Menu>
                <span className="label-name" title={name}>
                  {name}
                </span>
                <button
                  type="button"
                  className="label-remove"
                  aria-label={`Remove label ${name}`}
                  title="Remove label"
                  onClick={() => set(labels.filter((l) => l !== name))}
                >
                  <X size={11} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="combobox">
        <input
          id={id}
          className="text-input"
          placeholder={full ? `At most ${LIMITS.labelsPerCard} labels` : "Add a label…"}
          disabled={full}
          maxLength={LIMITS.label}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setActive(-1);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (!options.length) return;
              setOpen(true);
              const step = e.key === "ArrowDown" ? 1 : -1;
              setActive((i) => (i + step + options.length + (i < 0 && step < 0 ? 1 : 0)) % options.length);
            } else if (e.key === "Enter" || (e.key === "," && typed)) {
              e.preventDefault();
              if (showList && active >= 0) add(options[active]!.name);
              else if (typed) add(typed);
            } else if (e.key === "Backspace" && !draft && labels.length) {
              set(labels.slice(0, -1));
            } else if (e.key === "Escape" && (showList || draft)) {
              // Close the list (or clear the field) first; a second Escape closes the dialog.
              e.preventDefault();
              e.stopPropagation();
              if (showList) setOpen(false);
              else setDraft("");
              setActive(-1);
            }
          }}
        />
        {showList && (
          <ul id={listId} role="listbox" className="combobox-list" aria-label="Labels in this project">
            {options.map((option, i) => (
              <li
                key={`${option.isNew}-${option.name}`}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`combobox-option${i === active ? " is-active" : ""}`}
                // Keep focus in the input so the list stays open for the next label.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => add(option.name)}
              >
                {option.isNew ? (
                  <>
                    <Plus size={13} className="label-new-icon" aria-hidden />
                    <span className="combobox-name">
                      Create <LabelChip name={option.name} colors={colors} />
                    </span>
                  </>
                ) : (
                  <>
                    <span className="label-dot" style={chipStyle(labelColor(colors, option.name))} aria-hidden />
                    <span className="combobox-name">
                      <Highlight text={option.name} query={typed} />
                    </span>
                    <span className="combobox-meta">
                      {option.count} card{option.count === 1 ? "" : "s"}
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Bolds the part of `text` that matches the query. */
function Highlight({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}
