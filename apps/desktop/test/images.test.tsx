import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let images: typeof import("../src/renderer/images");
let chatMarkdown: typeof import("../src/renderer/chat/ChatMarkdown");

/** What the renderer asked the main process for, and what it answered. */
const calls: { channel: string; args: unknown[] }[] = [];
const files: Record<string, string> = { "/tmp/shot.png": "data:image/png;base64,AAAA" };

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { kban: unknown }).kban = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args });
      if (channel === "files:image") {
        const url = files[args[1] as string];
        return url ? { ok: true, image: { path: `/private${args[1]}`, size: 3, type: "image/png", url } } : { ok: false, error: "Only files in…" };
      }
      if (channel === "app:openPath") return { ok: true };
      throw new Error(`unexpected ${channel}`);
    },
    on: () => () => {},
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  images = await import("../src/renderer/images");
  chatMarkdown = await import("../src/renderer/chat/ChatMarkdown");
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
  document.body.innerHTML = "";
  calls.length = 0;
});

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  // Let the image calls answer.
  await act(async () => await new Promise((r) => setTimeout(r, 0)));
  return { host, root };
}

test("files load through the main process, from the session's folder; ones that don't load aren't shown", async () => {
  const { ImageSource, Thumbnails } = images;
  const { host } = await mount(
    <ImageSource.Provider value={{ projectId: "p1", base: "/w" }}>
      <Thumbnails paths={["/tmp/shot.png", "/Users/me/.ssh/id.png"]} inline={[{ type: "image/jpeg", url: "data:image/jpeg;base64,BBBB" }]} />
    </ImageSource.Provider>,
  );
  expect(calls.filter((c) => c.channel === "files:image").map((c) => c.args)).toEqual([
    ["p1", "/tmp/shot.png", "/w"],
    ["p1", "/Users/me/.ssh/id.png", "/w"],
  ]);
  expect([...host.querySelectorAll(".chat-image img")].map((img) => img.getAttribute("src"))).toEqual([
    "data:image/jpeg;base64,BBBB",
    "data:image/png;base64,AAAA",
  ]);
});

test("without a source nothing loads, and with nothing to show there's no strip", async () => {
  const { ImageSource, Thumbnails } = images;
  const bare = await mount(<Thumbnails paths={["/tmp/shot.png"]} />);
  expect(calls).toEqual([]);
  expect(bare.host.innerHTML).toBe("");
  const empty = await mount(
    <ImageSource.Provider value={{ projectId: "p1" }}>
      <Thumbnails paths={[]} />
    </ImageSource.Provider>,
  );
  expect(empty.host.innerHTML).toBe("");
});

test("a thumbnail opens larger; it opens in its app, and Escape closes it", async () => {
  const { ImageSource, Thumbnails } = images;
  const { host } = await mount(
    <ImageSource.Provider value={{ projectId: "p1" }}>
      <Thumbnails paths={["/tmp/shot.png"]} />
    </ImageSource.Provider>,
  );
  await act(async () => (host.querySelector(".chat-image") as HTMLButtonElement).click());
  const box = document.querySelector(".image-lightbox");
  expect(box?.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  expect(box?.querySelector(".image-lightbox-label")?.textContent).toBe("/tmp/shot.png");
  const open = [...box!.querySelectorAll("button")].find((b) => b.textContent?.includes("Open")) as HTMLButtonElement;
  await act(async () => open.click());
  expect(calls.at(-1)).toEqual({ channel: "app:openPath", args: ["p1", "/private/tmp/shot.png"] });
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(document.querySelector(".image-lightbox")).toBeNull();
});

// #124: the window's CSP lets images load only from data: URLs and the boards' servers, so an <img>
// of a local file or another site showed as a broken image in the chat.
test("agent Markdown has no image the window can't load: local ones become thumbnails, web ones links", async () => {
  const { ImageSource } = images;
  const { ChatMarkdown } = chatMarkdown;
  const source = [
    "Before ![before](/tmp/shot.png) and ![after shot](</tmp/after shot.png>), [![badge](https://x.test/b.svg)](https://x.test)",
    "",
    "![web](https://example.com/a.png) ![dot](data:image/png;base64,CCCC) ![ref][r] <img src=\"rel/c.png\" alt=\"raw\">",
    "",
    "[r]: /tmp/ref.png",
  ].join("\n");
  const { host } = await mount(
    <ImageSource.Provider value={{ projectId: "p1", base: "/w" }}>
      <ChatMarkdown source={source} />
    </ImageSource.Provider>,
  );
  const markdown = host.querySelector(".markdown")!;
  // Only the data: image is left as an <img> in the text.
  expect([...markdown.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["data:image/png;base64,CCCC"]);
  expect(markdown.textContent).toContain("Before before and after shot, badge");
  expect(markdown.textContent).toContain("ref raw");
  const web = [...markdown.querySelectorAll("a")].find((a) => a.textContent === "web");
  expect(web?.getAttribute("href")).toBe("https://example.com/a.png");
  expect(web?.getAttribute("rel")).toBe("noopener noreferrer");
  // Every local image is read by the main process, from the session's folder.
  expect(calls.filter((c) => c.channel === "files:image").map((c) => c.args[1]).sort()).toEqual(["/tmp/after shot.png", "/tmp/ref.png", "/tmp/shot.png", "rel/c.png"]);
  expect([...host.querySelectorAll(".chat-image img")].map((img) => img.getAttribute("src"))).toEqual(["data:image/png;base64,AAAA"]);
});

test("Markdown without images is left as rendered, and has no thumbnails while it streams", async () => {
  const { ImageSource } = images;
  const { ChatMarkdown, withLoadableImages } = chatMarkdown;
  expect(withLoadableImages("<p>a <b>b</b></p>")).toEqual({ html: "<p>a <b>b</b></p>", local: [] });
  const { host } = await mount(
    <ImageSource.Provider value={{ projectId: "p1" }}>
      <ChatMarkdown source="see ![shot](/tmp/shot.png)" thumbnails={false} />
    </ImageSource.Provider>,
  );
  expect(calls).toEqual([]);
  expect(host.querySelector("img")).toBeNull();
  expect(host.textContent?.trim()).toBe("see shot");
});
