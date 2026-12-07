import type { MenuItemConstructorOptions } from "electron";
import type { ContextMenuItem } from "../ipc/contract";

const MAX_ITEMS = 200;
const MAX_DEPTH = 3;
const MAX_LABEL = 120;

/**
 * Turns the renderer's description of a context menu into Electron menu items; picking one calls
 * `pick` with its id. Anything malformed is left out, and long or deep menus are cut short.
 */
export function contextMenuTemplate(items: unknown, pick: (id: string) => void): MenuItemConstructorOptions[] {
  let budget = MAX_ITEMS;
  const convert = (list: unknown, depth: number): MenuItemConstructorOptions[] => {
    if (!Array.isArray(list) || depth > MAX_DEPTH) return [];
    const out: MenuItemConstructorOptions[] = [];
    for (const raw of list as ContextMenuItem[]) {
      if (budget-- <= 0) break;
      if (!raw || typeof raw !== "object") continue;
      if ("type" in raw && raw.type === "separator") {
        out.push({ type: "separator" });
        continue;
      }
      if (!("label" in raw) || typeof raw.label !== "string") continue;
      const item: MenuItemConstructorOptions = { label: raw.label.slice(0, MAX_LABEL), enabled: raw.enabled !== false };
      if (typeof raw.checked === "boolean") Object.assign(item, { type: "checkbox", checked: raw.checked });
      if (raw.submenu !== undefined) item.submenu = convert(raw.submenu, depth + 1);
      else if (typeof raw.id === "string") {
        const id = raw.id;
        item.click = () => pick(id);
      }
      out.push(item);
    }
    return out;
  };
  return convert(items, 1);
}

/** What Electron says about a right-click the page didn't handle (a subset of its context-menu params). */
export interface TextMenuParams {
  isEditable: boolean;
  selectionText: string;
  misspelledWord: string;
  dictionarySuggestions: string[];
  linkURL: string;
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

export interface TextMenuActions {
  replaceMisspelling: (word: string) => void;
  learnSpelling: (word: string) => void;
  copyLink: (url: string) => void;
}

/**
 * The usual Mac menu for text: spelling suggestions, Cut, Copy and Paste, and Copy Link on a link.
 * Empty when there's nothing to offer, so plain right-clicks show no menu.
 */
export function textMenuTemplate(params: TextMenuParams, actions: TextMenuActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  if (params.isEditable && params.misspelledWord) {
    const suggestions = params.dictionarySuggestions.slice(0, 5);
    if (suggestions.length) for (const word of suggestions) items.push({ label: word, click: () => actions.replaceMisspelling(word) });
    else items.push({ label: "No Guesses Found", enabled: false });
    items.push({ label: "Learn Spelling", click: () => actions.learnSpelling(params.misspelledWord) }, { type: "separator" });
  }
  if (/^https?:\/\//.test(params.linkURL)) items.push({ label: "Copy Link", click: () => actions.copyLink(params.linkURL) }, { type: "separator" });
  if (params.isEditable) {
    items.push(
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    );
  } else if (params.selectionText.trim()) {
    items.push({ role: "copy" });
  }
  while (items.at(-1)?.type === "separator") items.pop();
  return items;
}
