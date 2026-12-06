import { Fragment, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { dragWidths, flexPane, loadWidths, saveWidths, splitColumns, type PaneSpec, type PaneWidths } from "./panes";

export interface SplitPane extends PaneSpec {
  label: string;
  node: ReactNode;
}

/** How far an arrow key moves a handle; with Shift, four times as far. */
const KEY_STEP = 16;

/**
 * Panes side by side with a handle between each pair: drag one, or focus it and use the arrow keys,
 * to resize the panes beside it; double-click it to put them back. `flex` takes up the rest of the
 * width when it's shown. Widths are remembered under `storageKey`.
 */
export function PaneSplit({ panes, flex, storageKey }: { panes: SplitPane[]; flex?: string; storageKey: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<PaneWidths>(() => loadWidths(localStorage, storageKey));
  const drag = useRef<{ handle: number; x: number; start: PaneWidths; total: number } | null>(null);
  const grow = flexPane(panes, flex);

  const commit = (next: PaneWidths) => {
    setWidths(next);
    saveWidths(localStorage, storageKey, next);
  };
  const total = () => container.current?.getBoundingClientRect().width ?? 0;

  const onPointerDown = (handle: number) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // Start from the widths on screen, which may be narrower than the saved ones in a small window.
    const start: PaneWidths = { ...widths };
    for (const pane of panes) {
      const el = container.current?.querySelector<HTMLElement>(`:scope > [data-pane="${pane.id}"]`);
      if (pane.id !== grow && el) start[pane.id] = el.getBoundingClientRect().width;
    }
    drag.current = { handle, x: event.clientX, start, total: total() };
    document.body.classList.add("is-resizing-panes");
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    setWidths(dragWidths(panes, d.start, flex, d.handle, event.clientX - d.x, d.total));
  };
  /** Ends a drag, however it ends: the button comes up, or the handle loses the pointer. */
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    document.body.classList.remove("is-resizing-panes");
    saveWidths(localStorage, storageKey, widths);
  };
  const onKeyDown = (handle: number) => (event: KeyboardEvent<HTMLDivElement>) => {
    const dir = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    event.preventDefault();
    commit(dragWidths(panes, widths, flex, handle, dir * KEY_STEP * (event.shiftKey ? 4 : 1), total()));
  };
  /** Back to the default widths of the two panes beside the handle. */
  const reset = (handle: number) => {
    const next = { ...widths };
    for (const pane of panes.slice(handle, handle + 2)) delete next[pane.id];
    commit(next);
  };

  return (
    <div ref={container} className="desk-split" style={{ gridTemplateColumns: splitColumns(panes, widths, flex) }}>
      {panes.map((pane, i) => (
        <Fragment key={pane.id}>
          {i > 0 && (
            <div
              className="desk-split-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label={`Resize ${panes[i - 1]!.label} and ${pane.label}`}
              tabIndex={0}
              onPointerDown={onPointerDown(i - 1)}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={onKeyDown(i - 1)}
              onDoubleClick={() => reset(i - 1)}
            />
          )}
          <div className="desk-split-pane" data-pane={pane.id}>
            {pane.node}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
