import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cliReleasePath } from "@kban/shared/cli-version";
import { CHECK_INTERVAL_MS, ORIGIN_PLACEHOLDER, checkOrigin, downloadRelease, isNewer, selfUpdate, shouldAutoCheck } from "../src/update";
import { generateSigningKey, publicKeyFor, signRelease, verifyRelease } from "../src/signature";

test("isNewer compares versions numerically", () => {
  expect(isNewer("1.4.0", "1.3.0")).toBe(true);
  expect(isNewer("1.10.0", "1.9.9")).toBe(true);
  expect(isNewer("2", "1.9")).toBe(true);
  expect(isNewer("1.3.0", "1.3.0")).toBe(false);
  expect(isNewer("1.3", "1.3.0")).toBe(false);
  expect(isNewer("1.2.9", "1.3.0")).toBe(false);
  expect(isNewer("<html>", "1.3.0")).toBe(false);
  expect(isNewer("", "1.3.0")).toBe(false);
});

test("auto-checks at most once a day, and never when turned off or in CI", () => {
  const now = 10 * CHECK_INTERVAL_MS;
  expect(shouldAutoCheck({}, null, now)).toBe(true);
  expect(shouldAutoCheck({}, now - CHECK_INTERVAL_MS, now)).toBe(true);
  expect(shouldAutoCheck({}, now - 1000, now)).toBe(false);
  expect(shouldAutoCheck({}, now + 5000, now)).toBe(true); // clock went backwards
  expect(shouldAutoCheck({ KBAN_NO_UPDATE: "1" }, null, now)).toBe(false);
  expect(shouldAutoCheck({ KANBAN_NO_UPDATE: "1" }, null, now)).toBe(false); // the name before the rename
  expect(shouldAutoCheck({ CI: "true" }, null, now)).toBe(false);
});

describe("signed updates", () => {
  const key = generateSigningKey();
  const other = generateSigningKey();
  const script = new TextEncoder().encode(`#!/usr/bin/env node\nconst SERVED_FROM = "${ORIGIN_PLACEHOLDER}";\nconsole.log("kban 1.10.0");\n`);

  test("a signature checks out only for the same key, version and bytes", () => {
    const sig = signRelease("1.10.0", script, key.privateKeyPem);
    expect(publicKeyFor(key.privateKeyPem)).toBe(key.publicKey);
    expect(verifyRelease("1.10.0", script, sig, key.publicKey)).toBe(true);
    expect(verifyRelease("1.10.0", script, `${sig}\n`, key.publicKey)).toBe(true);
    expect(verifyRelease("1.10.0", script, sig, other.publicKey)).toBe(false);
    expect(verifyRelease("1.11.0", script, sig, key.publicKey)).toBe(false);
    const tampered = script.slice();
    tampered[tampered.length - 2]! ^= 1;
    expect(verifyRelease("1.10.0", tampered, sig, key.publicKey)).toBe(false);
    expect(verifyRelease("1.10.0", script, "", key.publicKey)).toBe(false);
    expect(verifyRelease("1.10.0", script, "not base64 at all!", key.publicKey)).toBe(false);
    expect(verifyRelease("1.10.0", script, sig, "")).toBe(false);
  });

  test("only https origins, or http from this machine", () => {
    expect(() => checkOrigin("https://kban.dev")).not.toThrow();
    expect(() => checkOrigin("http://localhost:8787")).not.toThrow();
    expect(() => checkOrigin("http://127.0.0.1:8787")).not.toThrow();
    expect(() => checkOrigin("http://[::1]:8787")).not.toThrow();
    expect(() => checkOrigin("http://kban.dev")).toThrow(/https/);
    expect(() => checkOrigin("http://localhost.evil.example")).toThrow(/https/);
    expect(() => checkOrigin("ftp://kban.dev")).toThrow(/https/);
  });

  describe("downloadRelease", () => {
    let files: Record<string, string | Uint8Array<ArrayBuffer>> = {};
    let server: ReturnType<typeof Bun.serve>;
    let origin: string;
    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          const body = files[new URL(req.url).pathname];
          return body === undefined ? new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }) : new Response(body);
        },
      });
      origin = `http://127.0.0.1:${server.port}`;
    });
    afterAll(() => server.stop(true));

    const publish = (version: string, body: Uint8Array<ArrayBuffer>, signature?: string) => {
      files = { [cliReleasePath(version)]: body };
      if (signature !== undefined) files[`${cliReleasePath(version)}.sig`] = signature;
    };

    test("returns a correctly signed script with the origin filled in", async () => {
      publish("1.10.0", script, signRelease("1.10.0", script, key.privateKeyPem));
      const text = await downloadRelease(origin, "1.10.0", "1.9.0", key.publicKey);
      expect(text).toBe(new TextDecoder().decode(script).replace(ORIGIN_PLACEHOLDER, origin));
    });

    test("refuses a missing, wrong or other-version signature", async () => {
      publish("1.10.0", script);
      await expect(downloadRelease(origin, "1.10.0", "1.9.0", key.publicKey)).rejects.toThrow(/isn't signed/);
      publish("1.10.0", script, signRelease("1.10.0", script, other.privateKeyPem));
      await expect(downloadRelease(origin, "1.10.0", "1.9.0", key.publicKey)).rejects.toThrow(/isn't signed/);
      // An older release, signed in its day, offered as a newer one.
      publish("1.10.0", script, signRelease("1.8.0", script, key.privateKeyPem));
      await expect(downloadRelease(origin, "1.10.0", "1.9.0", key.publicKey)).rejects.toThrow(/isn't signed/);
    });

    test("refuses when this copy has no key, the version is odd, or the origin isn't https", async () => {
      publish("1.10.0", script, signRelease("1.10.0", script, key.privateKeyPem));
      await expect(downloadRelease(origin, "1.10.0", "1.9.0", "")).rejects.toThrow(/no key/);
      await expect(downloadRelease(origin, "../1.10.0", "1.9.0", key.publicKey)).rejects.toThrow(/odd version/);
      await expect(downloadRelease("http://kban.dev", "1.10.0", "1.9.0", key.publicKey)).rejects.toThrow(/https/);
    });

    test("selfUpdate refuses a plain-http origin before asking it anything", async () => {
      await expect(selfUpdate("http://kban.dev", "1.9.0", { XDG_CACHE_HOME: "/nonexistent" }, key.publicKey)).rejects.toThrow(/https/);
    });
  });
});

test("the built CLI has the origin placeholder only where the Worker should fill it in", async () => {
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/main.ts")], target: "node", format: "cjs" });
  expect(build.success).toBe(true);
  const text = await build.outputs[0]!.text();
  expect(text.split(ORIGIN_PLACEHOLDER).length - 1).toBe(1);
  expect(text).toContain(`SERVED_FROM = "${ORIGIN_PLACEHOLDER}"`);
});
