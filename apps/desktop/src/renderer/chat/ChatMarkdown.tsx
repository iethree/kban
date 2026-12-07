import { useMemo } from "react";
import { renderMarkdown } from "@kban/board-ui/Markdown";
import { Thumbnails } from "../images";
import { imageRefs, localPath } from "./model";

/**
 * Markdown from an agent: its messages, subagents' reports and its questions. The window shows
 * images only from data: URLs and the boards' servers (see rendererCsp), so any other <img> in it
 * would show as broken. Local files become their alt text, with a thumbnail the main process reads
 * (in the chat, where there's an ImageSource), and web images become links to them.
 */
export function ChatMarkdown({ source, thumbnails = true }: { source: string; /** False while the text streams. */ thumbnails?: boolean }) {
  const { html, local } = useMemo(() => withLoadableImages(renderMarkdown(source)), [source]);
  const paths = useMemo(() => [...new Set([...imageRefs(source), ...local])], [source, local]);
  return (
    <>
      <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
      {thumbnails && <Thumbnails paths={paths} />}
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
