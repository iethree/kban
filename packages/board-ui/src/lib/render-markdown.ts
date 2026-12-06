// The read-only Markdown renderer. The inline editor also uses it, to check that it can edit a
// description without changing how it looks.
import DOMPurify, { type Config, type DOMPurify as Purifier } from "dompurify";
import { marked } from "marked";

marked.setOptions({ gfm: true, breaks: true });

/**
 * Anyone with a project link can edit it, so rendered HTML must be sanitized. DOMPurify's
 * defaults stop scripts but still let a card restyle the whole app (<style>, style="…") or show
 * a convincing fake form ("re-enter your key"), so those go too.
 */
const SANITIZE: Config = {
  FORBID_TAGS: ["style", "form", "button", "textarea", "select", "option", "optgroup", "datalist", "fieldset", "legend", "label", "output"],
  FORBID_ATTR: ["style", "action", "formaction", "form"],
};

/** Adds this renderer's rules to a DOMPurify instance, and returns a renderer that uses it. */
export function createMarkdownRenderer(purify: Purifier): (source: string) => string {
  purify.addHook("uponSanitizeElement", (node, data) => {
    // The one input Markdown makes is a task-list checkbox ("- [x] done"); drop any other.
    if (data.tagName === "input" && (node as Element).getAttribute("type")?.toLowerCase() !== "checkbox") {
      node.parentNode?.removeChild(node);
    }
  });

  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
    // Task-list checkboxes are display only, as marked renders them.
    if (node.tagName === "INPUT") {
      for (const { name } of [...node.attributes]) {
        if (name !== "type" && name !== "checked") node.removeAttribute(name);
      }
      node.setAttribute("disabled", "");
    }
  });

  return (source) => purify.sanitize(marked.parse(source, { async: false }), SANITIZE);
}

export const renderMarkdown = createMarkdownRenderer(DOMPurify);
