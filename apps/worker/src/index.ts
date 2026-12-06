import { parseProjectPath } from "@kban/shared/urls";
import { toProjectUuid } from "@kban/shared/ids";
import { CLI_VERSION } from "@kban/shared/cli-version";
import { installScript, serveCli } from "./cli";
import { rootLlmsTxt } from "./llms";
import { serveMedia } from "./media";
import { HANDOVER_PATH, fromMovedHost, receiveHandover } from "./moved";
import { agentLinks, prefersMarkdown, rewriteHomePage, rewriteProjectPage } from "./pages";
import { statsRoom } from "./stats-room";

export { ProjectRoom } from "./project-room";
export { StatsRoom } from "./stats-room";

/** How long the public /api/stats answer is cached at the edge, so the page can't be used to hammer the registry. */
const STATS_CACHE_SECONDS = 300;

const ROUTE = /^\/api\/p\/([^/]+)(?:\/(ws|export|import|ops|activity|keys|access|media|llms\.txt|(?:documents|keys)\/[A-Za-z0-9_-]{1,64}))?\/?$/;

/** The methods each API action accepts; anything not listed is GET-only (HEAD included). */
function allowedMethods(action: string): string[] {
  if (action === "import" || action === "ops" || action === "media") return ["POST"];
  if (action === "keys") return ["GET", "HEAD", "POST"];
  if (action === "access") return ["GET", "HEAD", "PUT"];
  if (action.startsWith("keys/")) return ["DELETE"];
  return ["GET", "HEAD"];
}

/**
 * Project links are the only key to a project, so pages and API responses for
 * one must stay out of search results, and nothing should hand the URL to other
 * sites in a Referer header.
 */
const ROBOTS_TXT = `# Project URLs are private links: whoever has one can edit the project.
# Crawlers have no business with the API, which serves whole boards.
# Project pages (/p/...) are left crawlable on purpose: they answer with
# "X-Robots-Tag: noindex", and a crawler blocked here would never see that
# and could still list a bare URL it found linked somewhere else.
User-agent: *
Disallow: /api/
`;

function withPrivacyHeaders(res: Response, pathname: string): Response {
  // WebSocket upgrades can't be rebuilt, and carry nothing to index anyway.
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "same-origin");
  if (pathname.startsWith("/p/") || pathname.startsWith("/api/") || pathname.startsWith("/media/") || pathname === "/stats") headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request, env): Promise<Response> {
    const res = await route(request, env);
    return withPrivacyHeaders(res, new URL(request.url).pathname);
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const moved = fromMovedHost(request);
  if (moved) return moved;

  const url = new URL(request.url);
  if (url.pathname === HANDOVER_PATH) return receiveHandover(request);

  if (url.pathname === "/robots.txt") {
    return new Response(ROBOTS_TXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (url.pathname === "/install") return installScript(url.origin);
  // /kanban.js and /kanban.version are the paths CLIs used before the rename to kban; old copies update through them.
  if (url.pathname === "/kban.js" || url.pathname === "/kanban.js") return serveCli(env.ASSETS, url.origin);
  if (url.pathname === "/kban.version" || url.pathname === "/kanban.version") {
    return new Response(`${CLI_VERSION}\n`, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }

  if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    // Agents asking for Markdown get the instructions directly; browsers get the app with a hint.
    if (prefersMarkdown(request)) return markdown(rootLlmsTxt(url.origin));
    return rewriteHomePage(await env.ASSETS.fetch(request), url.origin);
  }

  // Uploaded images and videos: anyone with a file's URL may fetch it (see packages/shared/src/media.ts).
  if (url.pathname.startsWith("/media/")) return serveMedia(request, env.MEDIA, url.pathname.slice("/media/".length));

  if (url.pathname === "/llms.txt") {
    return markdown(rootLlmsTxt(url.origin));
  }

  if (url.pathname === "/api/stats") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return Response.json({ error: "Use GET" }, { status: 405, headers: { Allow: "GET" } });
    }
    return siteStats(request, env);
  }

  const match = url.pathname.match(ROUTE);
  if (match) {
    const [, projectId, action = ""] = match;
    const id = projectId ? toProjectUuid(projectId) : null;
    if (!id) {
      return Response.json({ error: "Invalid project id (expected a 22-character id or a UUID)" }, { status: 400 });
    }
    if (action === "ws" && request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const allowed = allowedMethods(action);
    if (!allowed.includes(request.method)) {
      const allow = allowed.filter((m) => m !== "HEAD").join(", ");
      return Response.json({ error: `Use ${allow}` }, { status: 405, headers: { Allow: allow } });
    }
    const stub = env.PROJECTS.get(env.PROJECTS.idFromName(id));
    // Normalise the path so the Durable Object always sees /api/p/<uuid>/<action>.
    return stub.fetch(new Request(new URL(`/api/p/${id}/${action}${url.search}`, url.origin), request));
  }

  // The unlisted stats page is part of the app; it's served here only so it gets a noindex header.
  if (url.pathname === "/stats" && (request.method === "GET" || request.method === "HEAD")) {
    return env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
  }

  if (url.pathname.startsWith("/api/")) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  // Project pages are a client-side app, so tell agents and scripts where the
  // content lives: Markdown on request, otherwise hints injected into the HTML.
  const route = parseProjectPath(url.pathname);
  if (route && (request.method === "GET" || request.method === "HEAD")) {
    const links = agentLinks(url.origin, route, url.searchParams.get("card"));
    if (prefersMarkdown(request)) {
      const stub = env.PROJECTS.get(env.PROJECTS.idFromName(route.id));
      const target = links.document ?? links.llms;
      const res = await stub.fetch(new Request(new URL(new URL(target).pathname, url.origin), { headers: request.headers }));
      const headers = new Headers(res.headers);
      headers.set("Vary", "Accept");
      headers.set("Content-Location", target);
      return new Response(res.body, { status: res.status, headers });
    }
    // The SPA shell is index.html; fetch it explicitly rather than relying on fallback.
    const shell = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
    return rewriteProjectPage(shell, links);
  }

  return env.ASSETS.fetch(request);
}

/** Site-wide usage numbers for the unlisted /stats page; public, and cached for a few minutes. */
async function siteStats(request: Request, env: Env): Promise<Response> {
  const cache = caches.default;
  const key = new Request(new URL("/api/stats", request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  const stats = await statsRoom(env).snapshot();
  const res = Response.json(stats, { headers: { "Cache-Control": `public, max-age=${STATS_CACHE_SECONDS}` } });
  await cache.put(key, res.clone());
  return res;
}

const markdown = (body: string) => new Response(body, { headers: { "Content-Type": "text/markdown; charset=utf-8", Vary: "Accept" } });
