import { describe, expect, test } from "bun:test";
import { RATE_LIMITED, RATE_LIMIT_PERIOD_SECONDS, clientKey, rateLimit, type Limiter } from "../src/rate-limit";

/** Lets `limit` requests through per key, like the binding within one period. */
class FakeLimiter implements Limiter {
  keys: string[] = [];
  constructor(private limit_ = 2) {}
  async limit({ key }: { key: string }) {
    this.keys.push(key);
    return { success: this.keys.filter((k) => k === key).length <= this.limit_ };
  }
}

const from = (ip?: string) => new Request("https://kban.test/api/p/x/export", { headers: ip ? { "CF-Connecting-IP": ip } : {} });

describe("clientKey", () => {
  test("an IPv4 address is its own key", () => {
    expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
  });

  test("IPv6 addresses in one /64 share a key, however they're written", () => {
    const key = "2001:db8:0:1::/64";
    expect(clientKey("2001:db8:0:1::1")).toBe(key);
    expect(clientKey("2001:0DB8:0000:0001:aaaa:bbbb:cccc:dddd")).toBe(key);
    expect(clientKey("2001:db8::1:0:0:0:9")).toBe(key);
    expect(clientKey("2001:db8:0:2::1")).not.toBe(key);
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
  });

  test("a request without an address is counted as unknown", () => {
    expect(clientKey(null)).toBe("unknown");
  });
});

describe("rateLimit", () => {
  test("lets requests through until the client's limit, then answers 429 with Retry-After", async () => {
    const limiter = new FakeLimiter(2);
    expect(await rateLimit(from("203.0.113.7"), limiter)).toBeNull();
    expect(await rateLimit(from("203.0.113.7"), limiter)).toBeNull();
    const res = (await rateLimit(from("203.0.113.7"), limiter))!;
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(RATE_LIMIT_PERIOD_SECONDS));
    expect(((await res.json()) as { code: string }).code).toBe(RATE_LIMITED);

    // Someone else is unaffected.
    expect(await rateLimit(from("198.51.100.1"), limiter)).toBeNull();
  });

  test("without the binding, or if it fails, requests go through", async () => {
    expect(await rateLimit(from("203.0.113.7"), undefined)).toBeNull();
    const broken: Limiter = { limit: async () => Promise.reject(new Error("down")) };
    const error = console.error;
    console.error = () => {};
    try {
      expect(await rateLimit(from("203.0.113.7"), broken)).toBeNull();
    } finally {
      console.error = error;
    }
  });
});
