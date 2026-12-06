// Headers the Worker adds to every response.

/**
 * Project links are the only key to a project, so pages and API responses for
 * one must stay out of search results, and nothing should hand the URL to other
 * sites in a Referer header. Responses that set their own Content-Security-Policy
 * (uploaded media) keep it; everything else gets the app's.
 */
export function withPrivacyHeaders(res: Response, url: URL): Response {
  // WebSocket upgrades can't be rebuilt, and carry nothing to index anyway.
  if (res.status === 101) return res;
  const { pathname } = url;
  const headers = new Headers(res.headers);
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "same-origin");
  if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", contentSecurityPolicy(url.origin));
  if (pathname.startsWith("/p/") || pathname.startsWith("/api/") || pathname.startsWith("/media/") || pathname === "/stats") headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * The Content-Security-Policy for the web app. Card text is rendered as HTML (sanitized, see
 * packages/board-ui/src/lib/render-markdown.ts) and project keys live in localStorage, so this
 * is the second line of defence: if anything ever slips through the sanitizer, it can't run
 * script, load anything from another site, post a form, or be framed.
 *
 * - Scripts: the bundle Bun builds into /chunk-*.js, plus the inline theme script in
 *   apps/web/src/index.html, allowed by its hash (a test checks the hash still matches).
 * - Styles: inline styles stay allowed: the agent hint uses a style attribute and the editor
 *   adds <style> elements. Card text can't use them; the sanitizer strips both.
 * - Images and video: this site only, which includes uploaded media (/media/<name>). Images
 *   from other sites are blocked so a card can't carry a tracking pixel. blob: and data: cover
 *   previews and the icons inlined in the CSS.
 * - Connections: the API and the project's sync WebSocket on this origin. The ws(s) origin is
 *   listed too, since older browsers don't count it as 'self'.
 */
export const THEME_SCRIPT_HASH = "sha256-20bIk6xIOW/wE3sePBSKUU4EgeU17xyQkwfR0zrwnzo=";

export function contentSecurityPolicy(origin: string): string {
  const socket = origin.replace(/^http/, "ws");
  return [
    "default-src 'self'",
    `script-src 'self' '${THEME_SCRIPT_HASH}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self' ${socket}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
