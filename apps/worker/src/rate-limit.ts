/**
 * Limits how often one client may call the project API, using the Workers Rate Limiting binding
 * (API_RATE_LIMIT in wrangler.jsonc). The limit is generous: a browser syncs over one WebSocket,
 * whose messages never pass through here, so only agents and scripts making many HTTP calls come
 * near it. Counting is per Cloudflare location and approximate, which is enough to stop floods.
 */

/** The binding's period in seconds. Keep it equal to `simple.period` in wrangler.jsonc. */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

export const RATE_LIMITED = "rate_limited";

/** The part of the Workers RateLimit binding used here, so tests can run without the Workers types. */
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Who a request is counted against: its IPv4 address, or the /64 network of an IPv6 address,
 * since one IPv6 client usually has a whole /64 to pick addresses from.
 */
export function clientKey(ip: string | null): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::", 2);
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** Returns a 429 response if the client has made too many requests, or null to go on. */
export async function rateLimit(request: Request, limiter: Limiter | undefined): Promise<Response | null> {
  if (!limiter) return null;
  let success: boolean;
  try {
    ({ success } = await limiter.limit({ key: clientKey(request.headers.get("CF-Connecting-IP")) }));
  } catch (err) {
    // Better to serve a request than refuse everyone because the limiter is down.
    console.error("Rate limiter failed:", err);
    return null;
  }
  if (success) return null;
  return Response.json(
    {
      ok: false,
      code: RATE_LIMITED,
      error: `Too many requests from your network. Wait a minute and try again.`,
    },
    { status: 429, headers: { "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS) } },
  );
}
