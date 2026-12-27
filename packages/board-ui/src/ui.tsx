import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import type { ColumnIcon } from "@kban/shared/column-icons";
import { isRunStale, type Card, type CardRun, type Priority } from "@kban/shared/types";
import { useReadOnly } from "./lib/readonly";
import { useTheme, type ThemePref } from "./lib/theme";

// -- Menu -------------------------------------------------------------------

const MenuContext = createContext<() => void>(() => {});

export function Menu({
  label,
  trigger,
  children,
  align = "end",
  triggerClassName = "",
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  align?: "start" | "end";
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Close only the menu, not a dialog it sits in.
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="menu" ref={ref}>
      <button
        type="button"
        className={`icon-btn ${triggerClassName}`.trim()}
        aria-label={label}
        title={label}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {trigger}
      </button>
      {open && (
        <div className={`menu-popover menu-${align}`} role="menu">
          <MenuContext.Provider value={() => setOpen(false)}>{children}</MenuContext.Provider>
        </div>
      )}
    </div>
  );
}

export function MenuItem({
  icon,
  children,
  onSelect,
  danger,
  disabled,
  checked,
}: {
  icon?: ReactNode;
  children: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Makes this one of a set of radio items; true marks the current choice. */
  checked?: boolean;
}) {
  const close = useContext(MenuContext);
  return (
    <button
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      className={`menu-item${danger ? " danger" : ""}`}
      disabled={disabled}
      onClick={() => {
        close();
        onSelect();
      }}
    >
      {icon}
      <span>{children}</span>
      {checked && <Check size={14} className="menu-check" aria-hidden />}
    </button>
  );
}

/** A row of colour swatches inside a Menu; picking one closes the menu. */
export function MenuSwatches({
  label,
  colors,
  value,
  onSelect,
  names,
}: {
  label: string;
  colors: readonly string[];
  value: string;
  onSelect: (color: string) => void;
  /** Spoken and hover names for the colours; the hex code otherwise. */
  names?: Record<string, string>;
}) {
  const close = useContext(MenuContext);
  return (
    <div className="menu-swatches" role="group" aria-label={label}>
      <span className="menu-swatches-label">{label}</span>
      <div className="menu-swatches-grid">
        {colors.map((color) => (
          <button
            key={color}
            type="button"
            role="menuitemradio"
            aria-checked={color === value}
            aria-label={names?.[color] ?? color}
            title={names?.[color] ?? color}
            className="swatch"
            style={{ background: color }}
            onClick={() => {
              close();
              onSelect(color);
            }}
          >
            {color === value && <Check size={12} strokeWidth={3} aria-hidden />}
          </button>
        ))}
      </div>
    </div>
  );
}

export const MenuSeparator = () => <div className="menu-sep" role="separator" />;

// -- Modal ------------------------------------------------------------------

export function Modal({
  open,
  onClose,
  children,
  className = "",
  dismissible = true,
  contained = false,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  dismissible?: boolean;
  /**
   * Centre the dialog in its nearest positioned ancestor and dim only that, instead of the whole
   * window: e.g. one pane of several, whose neighbours stay usable. The caller makes whatever it
   * covers inert.
   */
  contained?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open && !contained) el.showModal();
    if (open && !el.open && contained) {
      el.show();
      // show() doesn't always move focus in; the dialog takes it so Escape and Tab start here.
      if (!el.contains(document.activeElement)) el.focus();
    }
    if (!open && el.open) el.close();
  }, [open, contained]);

  // A non-modal dialog gets no cancel event, so Escape is handled here, the same way: only when
  // focus is inside, and only if nothing in it (a list, a menu, an editor) claimed the key first.
  // On window, so it runs after the document listeners those use.
  useEffect(() => {
    if (!open || !contained || !dismissible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !ref.current?.contains(e.target as Node)) return;
      e.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, contained, dismissible]);

  if (contained) {
    return (
      <div
        className="modal-host"
        hidden={!open}
        onPointerDown={(e) => {
          // Clicking the dimmed area around the dialog closes it.
          if (dismissible && e.target === e.currentTarget) onClose();
        }}
      >
        <dialog ref={ref} tabIndex={-1} className={`modal ${className}`}>
          {open && children}
        </dialog>
      </div>
    );
  }

  return (
    <dialog
      ref={ref}
      className={`modal ${className}`}
      onCancel={(e) => {
        e.preventDefault();
        if (dismissible) onClose();
      }}
      onPointerDown={(e) => {
        // Clicking the backdrop (the dialog element itself, outside the panel) closes it.
        if (dismissible && e.target === e.currentTarget) onClose();
      }}
    >
      {open && children}
    </dialog>
  );
}

// -- Text editing -----------------------------------------------------------

export function useAutosize(ref: React.RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const resize = () => {
      const el = ref.current;
      if (!el) return false;
      el.style.height = "auto";
      // Zero means it isn't laid out yet (e.g. inside a dialog that's about to open).
      if (el.scrollHeight === 0) return false;
      el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
      return true;
    };
    if (resize()) return;
    const frame = requestAnimationFrame(resize);
    return () => cancelAnimationFrame(frame);
  }, [ref, value]);
}

/** Text that turns into an input when clicked. Commits on blur or Enter. */
export function EditableText({
  value,
  onCommit,
  placeholder,
  multiline = false,
  className = "",
  maxLength,
  ariaLabel,
}: {
  value: string;
  onCommit: (next: string) => void;
  placeholder: string;
  multiline?: boolean;
  className?: string;
  maxLength?: number;
  ariaLabel: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useAutosize(textareaRef, draft ?? "");
  const readOnly = useReadOnly();

  if (readOnly) {
    // Nothing to prompt for when nobody here can fill it in.
    return value ? <div className={`editable is-static ${className}`}>{value}</div> : null;
  }

  const commit = () => {
    if (draft === null) return;
    const next = multiline ? draft.trimEnd() : draft.trim();
    if (next !== value) onCommit(next);
    setDraft(null);
  };

  if (draft === null) {
    return (
      <div
        role="button"
        tabIndex={0}
        aria-label={ariaLabel}
        className={`editable ${className}${value ? "" : " is-empty"}`}
        onClick={() => setDraft(value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setDraft(value);
          }
        }}
      >
        {value || placeholder}
      </div>
    );
  }

  const shared = {
    autoFocus: true,
    "aria-label": ariaLabel,
    className: `editable-input ${className}`,
    value: draft,
    placeholder,
    maxLength,
    onBlur: commit,
    onFocus: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => e.currentTarget.select(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setDraft(null);
      } else if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        commit();
      }
    },
  };

  return multiline ? (
    <textarea ref={textareaRef} rows={1} {...shared} onChange={(e) => setDraft(e.target.value)} />
  ) : (
    <input {...shared} onChange={(e) => setDraft(e.target.value)} />
  );
}

// -- Domain bits ------------------------------------------------------------

export const PRIORITY_LABEL: Record<Priority, string> = {
  none: "No priority",
  low: "Low",
  medium: "Medium",
  high: "High",
};

export function PriorityIcon({ priority }: { priority: Priority }) {
  const level = { none: 0, low: 1, medium: 2, high: 3 }[priority];
  return (
    <svg className={`priority-icon priority-${priority}`} width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 4}
          y={9 - i * 3}
          width="3"
          height={4 + i * 3}
          rx="1"
          className={i < level ? "on" : "off"}
        />
      ))}
    </svg>
  );
}

/** Workflow status glyphs from escherize/lll, drawn on a 14px grid. */
export function StatusIcon({ icon, size = 14 }: { icon: ColumnIcon; size?: number }) {
  const ring = <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />;
  return (
    <svg className={`status-icon st-${icon}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden>
      {icon === "backlog" && (
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.2 2.4" strokeLinecap="round" />
      )}
      {icon === "todo" && ring}
      {icon === "in-progress" && (
        <>
          {ring}
          <path d="M7 3.8 A3.2 3.2 0 0 1 10.2 7 L7 7 Z" fill="currentColor" />
        </>
      )}
      {icon === "in-review" && (
        <>
          {ring}
          <path d="M7 3.8 A3.2 3.2 0 1 1 3.8 7 L7 7 Z" fill="currentColor" />
        </>
      )}
      {icon === "done" && (
        <>
          <circle cx="7" cy="7" r="6.2" fill="currentColor" />
          <path d="M4.6 7.2 L6.3 8.9 L9.6 5.4" fill="none" className="st-cut" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {icon === "cancelled" && (
        <>
          <circle cx="7" cy="7" r="6.2" fill="currentColor" />
          <path d="M4.9 4.9 L9.1 9.1 M9.1 4.9 L4.9 9.1" className="st-cut" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

const THEME_ORDER: ThemePref[] = ["system", "light", "dark"];

export function ThemeToggle() {
  const [theme, setTheme] = useTheme();
  const next = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length]!;
  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  return (
    <button
      type="button"
      className="icon-btn"
      onClick={() => setTheme(next)}
      title={`Theme: ${theme} (switch to ${next})`}
      aria-label={`Theme: ${theme}. Switch to ${next}`}
    >
      <Icon size={16} />
    </button>
  );
}

/** The app mark; a project page tints it with the project's colour. */
export function Logo({ color }: { color?: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden className={`logo${color ? " is-tinted" : ""}`}>
      <rect x="1" y="1" width="18" height="18" rx="5" className="logo-bg" style={color ? { fill: color } : undefined} />
      <rect x="5" y="5" width="2.6" height="10" rx="1.3" className="logo-fg" />
      <rect x="8.7" y="5" width="2.6" height="6.5" rx="1.3" className="logo-fg" />
      <rect x="12.4" y="5" width="2.6" height="8" rx="1.3" className="logo-fg" />
    </svg>
  );
}

export function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

const RUN_LABEL: Record<CardRun["state"], string> = {
  running: "Agent working",
  "needs-you": "Needs you",
  idle: "Agent idle",
  failed: "Agent failed",
};

/** Re-renders every `ms`, for labels that depend on the time. */
function useNow(ms: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** A 4×4 dot-matrix equalizer, the mark of an agent working now. Pure CSS; see `.run-eq`. */
export function RunVisualizer() {
  return (
    <span className="run-eq" aria-hidden>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** A host that can see local sessions can supply their current badges by card id. */
export const CardRunContext = createContext<ReadonlyMap<string, { run: CardRun; live: boolean }>>(new Map());

/** The project a card is from, on a board that shows several (the desktop app's unified board). */
export interface CardProjectInfo {
  title: string;
  color: string;
  /** That project's label colours, which win over the board's. */
  labelColors: Record<string, string> | undefined;
}

/** Each card's project, by card id; empty on a board of one project, so cards show no project chip. */
export const CardProjectContext = createContext<ReadonlyMap<string, CardProjectInfo>>(new Map());

export function CardRunBadge({ card }: { card: Card }) {
  const local = useContext(CardRunContext).get(card.id);
  const run = local?.run ?? card.run;
  return run ? <RunBadge run={run} live={local?.live} /> : null;
}

/**
 * A card's agent session: a dot (a dancing dot-matrix equalizer while the agent works), plus a
 * label when someone needs to act. `live` says the caller can see the agent's process is running,
 * so a long turn that hasn't reported for a while still shows as working rather than stale.
 */
export function RunBadge({ run, live = false }: { run: CardRun; live?: boolean }) {
  const now = useNow(30_000);
  const stale = !live && isRunStale(run, now);
  const state = stale ? "stale" : run.state;
  const label = stale ? "Agent stopped reporting" : RUN_LABEL[run.state];
  const where = [run.person, run.machine].filter(Boolean).join(" on ");
  return (
    <span className={`run-badge run-${state}`} title={`${label}${where ? ` (${where})` : ""} · updated ${timeAgo(run.updatedAt)}`}>
      {state === "running" ? <RunVisualizer /> : <span className="run-dot" aria-hidden />}
      {state === "needs-you" && <span className="run-label">{label}</span>}
      <span className="sr-only">{label}</span>
    </span>
  );
}
