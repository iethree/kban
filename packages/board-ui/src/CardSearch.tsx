import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { columnIcon } from "@kban/shared/column-icons";
import type { Doc } from "@kban/shared/types";
import { CardLabels } from "./Labels";
import { searchCards } from "./lib/search";
import { Modal, StatusIcon } from "./ui";

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
const SHORTCUT = isMac ? "⌘K" : "Ctrl K";

/** True while the user is typing somewhere, so "/" and ⌘K are theirs. */
function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
}

/**
 * A Search button that opens a quick search over every card on the board; picking one opens it.
 * ⌘K / Ctrl+K or "/" opens it too, unless focus is in a text field or another dialog is open.
 */
export function CardSearch({
  doc,
  onOpenCard,
  contained = false,
  openRequest = null,
}: {
  doc: Pick<Doc, "columns" | "cards" | "labelColors">;
  onOpenCard: (id: string) => void;
  /** See Modal: keep the dialog to the nearest positioned ancestor. */
  contained?: boolean;
  /** A new object opens the search, e.g. from the desktop app's Find menu item. */
  openRequest?: object | null;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || isTyping(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      const wanted = (mod && !e.shiftKey && e.key.toLowerCase() === "k") || (!mod && e.key === "/");
      if (!wanted || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <button
        type="button"
        className="btn btn-sm btn-ghost card-search-trigger"
        onClick={() => setOpen(true)}
        title={`Search cards (${SHORTCUT})`}
        aria-keyshortcuts={isMac ? "Meta+K /" : "Control+K /"}
      >
        <Search size={14} />
        <span className="card-search-label">Search</span>
        <kbd>{SHORTCUT}</kbd>
      </button>
      <Modal open={open} onClose={() => setOpen(false)} contained={contained} className="search-modal">
        <SearchPanel
          doc={doc}
          onPick={(id) => {
            setOpen(false);
            onOpenCard(id);
          }}
        />
      </Modal>
    </>
  );
}

function SearchPanel({ doc, onPick }: { doc: Pick<Doc, "columns" | "cards" | "labelColors">; onPick: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const hits = useMemo(() => searchCards(doc, query), [doc, query]);
  const listRef = useRef<HTMLUListElement>(null);
  const id = useId();
  const optionId = (i: number) => `${id}-option-${i}`;
  const current = Math.min(active, hits.length - 1);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!hits.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((current + step + hits.length) % hits.length);
    } else if (e.key === "Enter" && hits[current]) {
      e.preventDefault();
      onPick(hits[current].card.id);
    }
  };

  return (
    <div className="search-panel">
      <div className="search-field">
        <Search size={16} aria-hidden />
        <input
          autoFocus
          type="text"
          role="combobox"
          aria-label="Search cards"
          aria-expanded={hits.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={hits.length ? optionId(current) : undefined}
          aria-autocomplete="list"
          placeholder="Search cards by title, description, label, assignee or #number"
          value={query}
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {hits.length ? (
        <ul ref={listRef} id={`${id}-list`} role="listbox" aria-label="Cards" className="search-results">
          {hits.map(({ card, column, snippet }, i) => (
            <li
              key={card.id}
              id={optionId(i)}
              data-index={i}
              role="option"
              aria-selected={i === current}
              className={`search-result${i === current ? " is-active" : ""}`}
              onMouseMove={() => i !== current && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(card.id)}
            >
              <span className="search-result-status" title={column.name}>
                <StatusIcon icon={columnIcon(column)} />
              </span>
              <span className="search-result-number">#{card.number}</span>
              <span className="search-result-main">
                <span className="search-result-title-row">
                  <span className={`search-result-title${card.title ? "" : " is-empty"}`}>{card.title || "Untitled"}</span>
                  <CardLabels labels={card.labels} colors={doc.labelColors} className="search-result-labels" />
                </span>
                {snippet && <span className="search-result-snippet">{snippet}</span>}
              </span>
              {card.assignee && <span className="search-result-assignee">{card.assignee}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="search-empty">{query.trim() ? "No cards match." : "No cards yet."}</p>
      )}
    </div>
  );
}
