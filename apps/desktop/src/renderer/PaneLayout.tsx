import { Fragment, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { GripVertical, X } from "lucide-react";
import {
  dragRows,
  dragWidths,
  dropAt,
  dropLabel,
  dropRect,
  flexPane,
  loadWidths,
  ROW_HANDLE,
  rowShares,
  saveWidths,
  splitColumns,
  type DropEdge,
  type PaneSpec,
  type PaneWidths,
} from "./panes";

export interface LayoutPane extends PaneSpec {
  label: string;
  icon: ComponentType<{ size?: number }>;
  node: ReactNode;
}

/**
 * Column `c`'s grid area. Both ends are given: to a pane laid over it (absolutely positioned), an
 * end left `auto` would be the far edge of the whole split.
 */
const area = (c: number) => ({ gridColumn: `${c * 2 + 1} / span 1`, gridRow: "1 / span 1" });

/** How far an arrow key moves a handle; with Shift, four times as far. */
const KEY_STEP = 16;
/** The shortest a stacked pane may be dragged to, title bar included. */
const MIN_ROW = 96;
/** How far the pointer moves on a title bar before it drags the pane rather than clicks it. */
const DRAG_SLOP = 4;

/**
 * Panes in columns, and stacked in a column, each under a small title bar: drag a title bar onto
 * another pane to move the pane beside, above or below it. The handles between columns and between
 * stacked panes resize them (drag, or focus and use the arrow keys; double-click to put them back).
 * The column holding `flex` takes up the rest of the width.
 *
 * Every pane is a child of the same element, in the same order wherever it sits, so moving one
 * never mounts it again: a terminal, a chat's draft and scroll position stay as they were.
 */
export function PaneLayout({
  panes,
  columns,
  flex,
  widthsKey,
  heightsKey,
  resetRequest,
  onMove,
  onClose,
}: {
  /** The panes shown, in a fixed order; `columns` says where each one sits. */
  panes: LayoutPane[];
  columns: string[][];
  flex?: string;
  widthsKey: string;
  heightsKey: string;
  /** A new object puts every width and height back to its default. */
  resetRequest?: object | null;
  onMove: (pane: string, target: string, edge: DropEdge) => void;
  onClose: (pane: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<PaneWidths>(() => loadWidths(localStorage, widthsKey));
  const [heights, setHeights] = useState<PaneWidths>(() => loadWidths(localStorage, heightsKey));
  const byId = new Map(panes.map((pane) => [pane.id, pane]));
  const shown = columns.map((column) => column.filter((id) => byId.has(id))).filter((column) => column.length > 0);
  // A column sizes like the pane at its top, and may be no narrower than its widest pane allows.
  const specs: PaneSpec[] = shown.map((column) => {
    const top = byId.get(column[0]!)!;
    return { id: top.id, min: Math.max(...column.map((id) => byId.get(id)!.min)), width: top.width };
  });
  const flexColumn = shown.find((column) => column.includes(flex ?? ""))?.[0];
  const grow = flexPane(specs, flexColumn);

  useEffect(() => {
    if (!resetRequest) return;
    setWidths({});
    setHeights({});
    saveWidths(localStorage, widthsKey, {});
    saveWidths(localStorage, heightsKey, {});
  }, [resetRequest, widthsKey, heightsKey]);

  const commitWidths = (next: PaneWidths) => {
    setWidths(next);
    saveWidths(localStorage, widthsKey, next);
  };
  const commitHeights = (next: PaneWidths) => {
    setHeights(next);
    saveWidths(localStorage, heightsKey, next);
  };
  const columnEl = (i: number) => container.current?.querySelector<HTMLElement>(`:scope > [data-column="${i}"]`) ?? null;
  const totalWidth = () => container.current?.getBoundingClientRect().width ?? 0;
  const columnHeight = (i: number) => columnEl(i)?.getBoundingClientRect().height ?? 0;

  // Resizing: a handle between columns, or between two panes stacked in one.
  const resize = useRef<
    | { kind: "column"; handle: number; x: number; start: PaneWidths; total: number }
    | { kind: "row"; column: number; handle: number; y: number; start: PaneWidths; height: number }
    | null
  >(null);
  const beginResize = (event: PointerEvent<HTMLDivElement>, cursor: "col" | "row") => {
    if (event.button !== 0) return false;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add("is-resizing-panes", cursor === "row" ? "is-resizing-rows" : "is-resizing-columns");
    return true;
  };
  const onColumnHandleDown = (handle: number) => (event: PointerEvent<HTMLDivElement>) => {
    if (!beginResize(event, "col")) return;
    // Start from the widths on screen, which may be narrower than the saved ones in a small window.
    const start: PaneWidths = { ...widths };
    specs.forEach((spec, i) => {
      const el = columnEl(i);
      if (spec.id !== grow && el) start[spec.id] = el.getBoundingClientRect().width;
    });
    resize.current = { kind: "column", handle, x: event.clientX, start, total: totalWidth() };
  };
  const onRowHandleDown = (column: number, handle: number) => (event: PointerEvent<HTMLDivElement>) => {
    if (!beginResize(event, "row")) return;
    resize.current = { kind: "row", column, handle, y: event.clientY, start: { ...heights }, height: columnHeight(column) };
  };
  const onResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    const r = resize.current;
    if (r?.kind === "column") setWidths(dragWidths(specs, r.start, flexColumn, r.handle, event.clientX - r.x, r.total));
    else if (r?.kind === "row" && shown[r.column]) setHeights(dragRows(shown[r.column]!, r.start, r.handle, event.clientY - r.y, r.height, MIN_ROW));
  };
  /** Ends a resize, however it ends: the button comes up, or the handle loses the pointer. */
  const endResize = (event: PointerEvent<HTMLDivElement>) => {
    const r = resize.current;
    if (!r) return;
    resize.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    document.body.classList.remove("is-resizing-panes", "is-resizing-rows", "is-resizing-columns");
    if (r.kind === "column") saveWidths(localStorage, widthsKey, widths);
    else saveWidths(localStorage, heightsKey, heights);
  };
  const onColumnKey = (handle: number) => (event: KeyboardEvent<HTMLDivElement>) => {
    const dir = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    event.preventDefault();
    commitWidths(dragWidths(specs, widths, flexColumn, handle, dir * KEY_STEP * (event.shiftKey ? 4 : 1), totalWidth()));
  };
  const onRowKey = (column: number, handle: number) => (event: KeyboardEvent<HTMLDivElement>) => {
    const dir = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!dir) return;
    event.preventDefault();
    commitHeights(dragRows(shown[column]!, heights, handle, dir * KEY_STEP * (event.shiftKey ? 4 : 1), columnHeight(column), MIN_ROW));
  };
  /** Back to the default sizes of the two columns or panes beside a handle. */
  const resetPair = (sizes: PaneWidths, ids: string[], commit: (next: PaneWidths) => void) => {
    const next = { ...sizes };
    for (const id of ids) delete next[id];
    commit(next);
  };

  // Moving: drag a pane's title bar onto another pane. The panes are measured once, when the drag
  // begins, and the pointer is read at most once a frame. A ghost of the title bar follows the
  // pointer without React drawing anything; React draws again only when the drop target changes.
  const move = useRef<{
    pane: string;
    x: number;
    y: number;
    started: boolean;
    /** Where the pointer was last. */
    at: { x: number; y: number };
    rects: { id: string; rect: DOMRect }[];
    origin: { left: number; top: number };
    frame: number;
  } | null>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  /** Where the pane would go, and the box that shows it; `shown` is false over no target, so the box fades where it was. */
  const [drop, setDrop] = useState<{ target: string; edge: DropEdge; box: { left: number; top: number; width: number; height: number }; shown: boolean } | null>(null);
  const placeGhost = (el: HTMLDivElement | null) => {
    const at = move.current?.at;
    if (el && at) el.style.transform = `translate(${at.x + 14}px, ${at.y + 8}px)`;
  };
  const followPointer = () => {
    const m = move.current;
    if (!m) return;
    m.frame = 0;
    placeGhost(ghost.current);
    const next = dropAt(m.rects, m.pane, m.at.x, m.at.y);
    setDrop((prev) => {
      if (!next) return prev && prev.shown ? { ...prev, shown: false } : prev;
      if (prev?.shown && prev.target === next.target && prev.edge === next.edge) return prev;
      const rect = m.rects.find((r) => r.id === next.target)!.rect;
      return { ...next, box: dropRect(rect, next.edge, m.origin), shown: true };
    });
  };
  const stopMove = () => {
    const m = move.current;
    move.current = null;
    if (m?.frame) cancelAnimationFrame(m.frame);
    document.body.classList.remove("is-moving-pane");
    setMoving(null);
    setDrop(null);
    return m;
  };
  const onTitleDown = (pane: string) => (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const at = { x: event.clientX, y: event.clientY };
    move.current = { pane, ...at, started: false, at, rects: [], origin: { left: 0, top: 0 }, frame: 0 };
  };
  const onTitleMove = (event: PointerEvent<HTMLElement>) => {
    const m = move.current;
    if (!m) return;
    m.at = { x: event.clientX, y: event.clientY };
    if (!m.started) {
      if (Math.hypot(event.clientX - m.x, event.clientY - m.y) < DRAG_SLOP) return;
      m.started = true;
      // The layout doesn't change while a pane is dragged, so these hold until it's dropped.
      m.rects = [...(container.current?.querySelectorAll<HTMLElement>(":scope > [data-pane]") ?? [])].map((el) => ({ id: el.dataset.pane!, rect: el.getBoundingClientRect() }));
      m.origin = container.current?.getBoundingClientRect() ?? m.origin;
      setMoving(m.pane);
      document.body.classList.add("is-moving-pane");
    }
    if (!m.frame) m.frame = requestAnimationFrame(followPointer);
  };
  const endMove = (event: PointerEvent<HTMLElement>, commit: boolean) => {
    if (!move.current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const m = stopMove()!;
    const target = m.started && commit ? dropAt(m.rects, m.pane, event.clientX, event.clientY) : null;
    if (target) onMove(m.pane, target.target, target.edge);
  };
  // Escape drops the pane back where it was.
  useEffect(() => {
    if (!moving) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") stopMove();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moving]);
  const movingPane = moving ? byId.get(moving) : undefined;

  // Where each pane sits: its column, and its share of the column's height.
  const place = new Map<string, { column: number; top: string; height: string }>();
  const rowHandles: ReactNode[] = [];
  shown.forEach((column, c) => {
    const shares = rowShares(column, heights);
    const room = `(100% - ${(column.length - 1) * ROW_HANDLE}px)`;
    let above = 0;
    column.forEach((id, r) => {
      place.set(id, { column: c, top: `calc(${above} * ${room} + ${r * ROW_HANDLE}px)`, height: `calc(${shares[r]} * ${room})` });
      above += shares[r]!;
      if (r < column.length - 1) {
        rowHandles.push(
          <div
            key={`row:${c}:${r}`}
            className="desk-split-handle desk-row-handle"
            style={{ ...area(c), top: `calc(${above} * ${room} + ${r * ROW_HANDLE}px)`, height: ROW_HANDLE }}
            role="separator"
            aria-orientation="horizontal"
            aria-label={`Resize ${byId.get(id)!.label} and ${byId.get(column[r + 1]!)!.label}`}
            tabIndex={0}
            onPointerDown={onRowHandleDown(c, r)}
            onPointerMove={onResizeMove}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onLostPointerCapture={endResize}
            onKeyDown={onRowKey(c, r)}
            onDoubleClick={() => resetPair(heights, [id, column[r + 1]!], commitHeights)}
          />,
        );
      }
    });
  });

  return (
    <div ref={container} className="desk-split desk-layout" style={{ gridTemplateColumns: splitColumns(specs, widths, flexColumn) }}>
      {shown.map((column, c) => (
        <Fragment key={column[0]}>
          {c > 0 && (
            <div
              className="desk-split-handle"
              style={{ gridColumn: c * 2, gridRow: 1 }}
              role="separator"
              aria-orientation="vertical"
              aria-label={`Resize ${byId.get(shown[c - 1]![0]!)!.label} and ${byId.get(column[0]!)!.label}`}
              tabIndex={0}
              onPointerDown={onColumnHandleDown(c - 1)}
              onPointerMove={onResizeMove}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onLostPointerCapture={endResize}
              onKeyDown={onColumnKey(c - 1)}
              onDoubleClick={() => resetPair(widths, [specs[c - 1]!.id, specs[c]!.id], commitWidths)}
            />
          )}
          {/* Holds the column's place in the grid; the panes are laid over it. */}
          <div className="desk-layout-column" data-column={c} style={area(c)} />
        </Fragment>
      ))}
      {rowHandles}
      {panes.map((pane) => {
        const at = place.get(pane.id);
        if (!at) return null;
        const Icon = pane.icon;
        return (
          <section
            key={pane.id}
            className={`desk-layout-pane${moving === pane.id ? " is-moving" : ""}`}
            data-pane={pane.id}
            tabIndex={-1}
            aria-label={pane.label}
            style={{ ...area(at.column), top: at.top, height: at.height }}
          >
            <header
              className="desk-pane-titlebar"
              title="Drag to move this pane"
              onPointerDown={onTitleDown(pane.id)}
              onPointerMove={onTitleMove}
              onPointerUp={(e) => endMove(e, true)}
              onPointerCancel={(e) => endMove(e, false)}
              onLostPointerCapture={(e) => endMove(e, false)}
            >
              <GripVertical size={12} className="desk-pane-grip" aria-hidden />
              <Icon size={12} />
              <span className="desk-pane-title">{pane.label}</span>
              <button type="button" className="desk-pane-close" onClick={() => onClose(pane.id)} aria-label={`Close ${pane.label}`} title={`Close ${pane.label}`}>
                <X size={12} />
              </button>
            </header>
            <div className="desk-split-pane">{pane.node}</div>
          </section>
        );
      })}
      {drop && (
        <div
          className={`desk-drop-indicator${drop.shown ? " is-shown" : ""}`}
          style={{ transform: `translate(${drop.box.left}px, ${drop.box.top}px)`, width: drop.box.width, height: drop.box.height }}
          aria-hidden
        >
          <span className="desk-drop-label">{dropLabel(drop.edge, byId.get(drop.target)?.label ?? drop.target)}</span>
        </div>
      )}
      {movingPane && (
        <div className="desk-pane-ghost" ref={(el) => { ghost.current = el; placeGhost(el); }} aria-hidden>
          <GripVertical size={12} />
          <movingPane.icon size={12} />
          <span>{movingPane.label}</span>
        </div>
      )}
    </div>
  );
}
