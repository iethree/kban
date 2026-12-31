import { memo, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { renderMarkdown } from "@kban/board-ui/Markdown";
import { fenceLanguage, highlight, languageLabel, loadLanguage } from "../code/highlight";
import { Thumbnails } from "../images";
import { CopyButton } from "./CopyButton";
import { imageRefs, localPath } from "./model";

/**
 * Markdown from an agent: its messages, subagents' reports and its questions. The window shows
 * images only from data: URLs and the boards' servers (see rendererCsp), so any other <img> in it
 * would show as broken. Local files become their alt text, with a thumbnail the main process reads
 * (in the chat, where there's an ImageSource), and web images become links to them.
 */
export const ChatMarkdown = memo(function ChatMarkdown({
  source,
  thumbnails = true,
}: {
  source: string;
  /** False while the text streams. */ thumbnails?: boolean;
}) {
  const { html, local } = useMemo(() => withLoadableImages(renderMarkdown(source)), [source]);
  const paths = useMemo(() => [...new Set([...imageRefs(source), ...local])], [source, local]);
  return (
    <>
      {thumbnails && html.includes("<pre>") ? <WithCode html={html} /> : <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />}
      {thumbnails && <Thumbnails paths={paths} />}
    </>
  );
});

/** Replace fenced code in the sanitized markup, including inside lists and quotes.
 * Use actual DOM nodes as portal targets so message HTML cannot name an action. */
function WithCode({ html }: { html: string }) {
  const { body, blocks } = useMemo(() => {
    const body = document.createElement("div");
    body.className = "markdown";
    body.innerHTML = html;
    const blocks = [...body.querySelectorAll("pre > code:only-child")].map((code) => {
      const slot = document.createElement("div");
      slot.className = "chat-code";
      code.parentElement!.replaceWith(slot);
      const tag = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9) ?? "";
      return { slot, tag, text: code.textContent ?? "" };
    });
    return { body, blocks };
  }, [html]);
  return (
    <>
      <div
        ref={(el) => {
          if (el) el.replaceChildren(body);
        }}
        className="chat-code-body"
      />
      {blocks.map(({ slot, tag, text }, i) => createPortal(<CodeBlock tag={tag} text={text} />, slot, String(i)))}
    </>
  );
}

function CodeBlock({ tag, text }: { tag: string; text: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const language = fenceLanguage(tag);
  useEffect(() => {
    let live = true;
    if (language)
      void loadLanguage(language).then((ok) => {
        if (live && ok) setHtml(highlight(text, language));
      });
    return () => {
      live = false;
    };
  }, [language, text]);
  return (
    <>
      <div className="chat-code-head">
        <span>{(html && language && languageLabel(language)) || tag || "Code"}</span>
        <CopyButton label="Copy code" text={text} />
      </div>
      <pre>{html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}</pre>
    </>
  );
}

/**
 * Rendered Markdown with only the images the window can load: data: images stay, web images
 * become links, and local ones become their alt text. Returns the local images' paths, to load
 * as thumbnails.
 */
export function withLoadableImages(html: string): { html: string; local: string[] } {
  if (!html.includes("<img")) return { html, local: [] };
  const template = document.createElement("template");
  template.innerHTML = html;
  const local: string[] = [];
  for (const img of template.content.querySelectorAll("img")) {
    const src = img.getAttribute("src")?.trim() ?? "";
    const alt = img.getAttribute("alt") ?? "";
    if (/^data:image\//i.test(src)) continue;
    // An image in a link, e.g. a badge, becomes its text: links can't nest.
    if (/^https?:\/\//i.test(src) && !img.closest("a")) {
      const link = document.createElement("a");
      link.setAttribute("href", src);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      link.textContent = alt || src;
      img.replaceWith(link);
      continue;
    }
    const path = src && !/^https?:/i.test(src) ? localPath(src) : null;
    if (path) local.push(path);
    img.replaceWith(alt);
  }
  return { html: template.innerHTML, local };
}
