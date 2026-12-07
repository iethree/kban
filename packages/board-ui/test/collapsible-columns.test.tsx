import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DndContext } from "@dnd-kit/core";
import type { Card, Column } from "@kban/shared/types";
import { AddColumn } from "../src/BoardView";
import { BoardColumn } from "../src/Column";
import { loadCollapsed, toggleCollapsed } from "../src/lib/collapsed";
import { ReadOnlyContext } from "../src/lib/readonly";

const card = (id: string, title: string): Card => ({
  id,
  number: 1,
  title,
  description: "",
  priority: "none",
  size: "none",
  assignee: "",
  createdAt: 0,
  updatedAt: 0,
});

const column: Column = { id: "col1", name: "In review", cardIds: ["a", "b"] };
const cards = { a: card("a", "First card"), b: card("b", "Second card") };

function render(collapsed: boolean, readOnly = false) {
  return renderToStaticMarkup(
    <ReadOnlyContext value={readOnly}>
      <DndContext>
        <BoardColumn
          column={column}
          cardIds={column.cardIds}
          cards={cards}
          labelColors={undefined}
          index={0}
          columnCount={1}
          collapsed={collapsed}
          onToggleCollapsed={() => {}}
          dispatch={() => {}}
          onOpenCard={() => {}}
        />
      </DndContext>
    </ReadOnlyContext>,
  );
}

describe("collapsed columns", () => {
  test("a collapsed column shows its name, icon and count in an expand toggle, but no cards", () => {
    const html = render(true);
    expect(html).toContain("is-collapsed");
    expect(html).toMatch(/<button[^>]*class="column-expand"[^>]*aria-expanded="false"/);
    expect(html).toContain("In review");
    expect(html).toContain('class="column-count">2<');
    expect(html).toContain("status-icon");
    expect(html).not.toContain("First card");
    expect(html).not.toContain("Add card");
  });

  test("an expanded column has a collapse toggle beside its cards", () => {
    const html = render(false);
    expect(html).not.toContain("is-collapsed");
    expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*aria-label="Collapse In review"/);
    expect(html).toContain("First card");
  });

  test("columns and cards carry their ids, for the desktop app's context menus", () => {
    expect(render(true)).toContain('data-column-id="col1"');
    expect(render(false)).toContain('data-column-id="col1"');
    expect(render(false)).toContain('data-card-id="a"');
  });

  test("read-only viewers can still collapse columns", () => {
    const html = render(false, true);
    expect(html).toContain('aria-label="Collapse In review"');
    expect(html).not.toContain("Add card to");
  });
});

test("the add column button is just a labelled +", () => {
  const html = renderToStaticMarkup(<AddColumn onAdd={() => {}} disabled={false} />);
  expect(html).toContain('aria-label="Add column"');
  expect(html).not.toContain(">Add column<");
});

describe("collapsed set", () => {
  const store = (value: string | null) => ({ getItem: () => value, setItem: () => {} });

  test("loads saved ids and ignores junk", () => {
    expect([...loadCollapsed(store('["a","b"]'), "k")]).toEqual(["a", "b"]);
    expect([...loadCollapsed(store('["a",3]'), "k")]).toEqual(["a"]);
    expect(loadCollapsed(store("{nope"), "k").size).toBe(0);
    expect(loadCollapsed(store('{"a":1}'), "k").size).toBe(0);
    expect(loadCollapsed(store(null), "k").size).toBe(0);
    expect(loadCollapsed(undefined, "k").size).toBe(0);
  });

  test("toggles, opens and closes, returning the same set when nothing changes", () => {
    const empty = new Set<string>();
    const closed = toggleCollapsed(empty, "a");
    expect([...closed]).toEqual(["a"]);
    expect(toggleCollapsed(closed, "a").size).toBe(0);
    expect(toggleCollapsed(closed, "a", false)).toBe(closed);
    expect(toggleCollapsed(empty, "a", true)).toBe(empty);
    expect(toggleCollapsed(closed, "a", true).size).toBe(0);
  });
});
