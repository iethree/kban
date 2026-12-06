import { describe, expect, test } from "bun:test";
import { contentSecurityPolicy, THEME_SCRIPT_HASH, withPrivacyHeaders } from "../src/headers";

const directives = (csp: string) => new Map(csp.split(/;\s*/).map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));

describe("contentSecurityPolicy", () => {
  const csp = directives(contentSecurityPolicy("https://kban.dev"));

  test("allows only this site's scripts and the inline theme script", () => {
    expect(csp.get("script-src")).toEqual(["'self'", `'${THEME_SCRIPT_HASH}'`]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
  });

  test("allows the sync WebSocket on this origin", () => {
    expect(csp.get("connect-src")).toEqual(["'self'", "wss://kban.dev"]);
    expect(directives(contentSecurityPolicy("http://localhost:8787")).get("connect-src")).toEqual(["'self'", "ws://localhost:8787"]);
  });

  test("shows uploaded media but not images from other sites", () => {
    expect(csp.get("img-src")).toEqual(["'self'", "data:", "blob:"]);
    expect(csp.get("media-src")).toEqual(["'self'", "blob:"]);
  });

  test("can't be framed and posts no forms", () => {
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("form-action")).toEqual(["'none'"]);
  });

  test("the hash matches every inline script in the app's HTML", async () => {
    // If this fails, the inline script in index.html changed: put its new hash in THEME_SCRIPT_HASH.
    const html = await Bun.file(new URL("../../web/src/index.html", import.meta.url)).text();
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(inline).toHaveLength(1);
    const hash = `sha256-${new Bun.CryptoHasher("sha256").update(inline[0]!).digest("base64")}`;
    expect(hash).toBe(THEME_SCRIPT_HASH);
  });
});

describe("withPrivacyHeaders", () => {
  const url = new URL("https://kban.dev/p/abc");

  test("adds the policy, referrer policy and noindex to app pages", () => {
    const res = withPrivacyHeaders(new Response("<html></html>", { headers: { "Content-Type": "text/html" } }), url);
    expect(res.headers.get("Content-Security-Policy")).toBe(contentSecurityPolicy("https://kban.dev"));
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
  });

  test("keeps a response's own policy (uploaded media sets a stricter one)", () => {
    const own = "default-src 'none'; sandbox";
    const res = withPrivacyHeaders(new Response("x", { headers: { "Content-Security-Policy": own } }), new URL("https://kban.dev/media/x.png"));
    expect(res.headers.get("Content-Security-Policy")).toBe(own);
  });
});
