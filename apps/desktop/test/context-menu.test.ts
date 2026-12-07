import { describe, expect, test } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";
import { contextMenuTemplate, textMenuTemplate, type TextMenuParams } from "../src/main/context-menu";

describe("context menus from the renderer", () => {
  test("builds items, submenus and separators; picking one sends its id", () => {
    const picked: string[] = [];
    const template = contextMenuTemplate(
      [
        { id: "1", label: "Open" },
        { type: "separator" },
        { label: "Move To", submenu: [{ id: "2", label: "Done", checked: false }, { id: "3", label: "To do", checked: true, enabled: false }] },
      ],
      (id) => picked.push(id),
    );
    expect(template.map((i) => i.label ?? i.type)).toEqual(["Open", "separator", "Move To"]);
    const sub = template[2]!.submenu as MenuItemConstructorOptions[];
    expect(sub[1]).toMatchObject({ label: "To do", type: "checkbox", checked: true, enabled: false });
    (template[0]!.click as () => void)();
    (sub[0]!.click as () => void)();
    expect(picked).toEqual(["1", "2"]);
  });

  test("leaves out malformed items and cuts long labels and deep menus short", () => {
    const deep = { label: "1", submenu: [{ label: "2", submenu: [{ label: "3", submenu: [{ label: "4", id: "x" }] }] }] };
    const template = contextMenuTemplate([null, 3, { id: "a" }, { label: 7 }, { label: "x".repeat(500), id: "b" }, deep], () => {});
    expect(template).toHaveLength(2);
    expect(template[0]!.label).toHaveLength(120);
    const third = ((template[1]!.submenu as MenuItemConstructorOptions[])[0]!.submenu as MenuItemConstructorOptions[])[0]!;
    expect(third.submenu).toEqual([]);
    expect(contextMenuTemplate("nope", () => {})).toEqual([]);
  });
});

describe("the text menu", () => {
  const params = (over: Partial<TextMenuParams>): TextMenuParams => ({
    isEditable: false,
    selectionText: "",
    misspelledWord: "",
    dictionarySuggestions: [],
    linkURL: "",
    editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
    ...over,
  });
  const actions = { replaceMisspelling: () => {}, learnSpelling: () => {}, copyLink: () => {} };
  const labels = (t: MenuItemConstructorOptions[]) => t.map((i) => i.label ?? i.role ?? i.type);

  test("nothing for a plain right-click", () => {
    expect(textMenuTemplate(params({}), actions)).toEqual([]);
  });

  test("cut, copy and paste in a field, with spelling suggestions first", () => {
    const replaced: string[] = [];
    const t = textMenuTemplate(params({ isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tea"] }), { ...actions, replaceMisspelling: (w) => replaced.push(w) });
    expect(labels(t)).toEqual(["the", "tea", "Learn Spelling", "separator", "cut", "copy", "paste", "separator", "selectAll"]);
    expect(t[4]!.enabled).toBe(false);
    (t[0]!.click as () => void)();
    expect(replaced).toEqual(["the"]);
  });

  test("copy for selected text, and Copy Link on web links only", () => {
    expect(labels(textMenuTemplate(params({ selectionText: "hello" }), actions))).toEqual(["copy"]);
    expect(labels(textMenuTemplate(params({ linkURL: "https://example.com" }), actions))).toEqual(["Copy Link"]);
    expect(textMenuTemplate(params({ linkURL: "javascript:alert(1)" }), actions)).toEqual([]);
  });
});
