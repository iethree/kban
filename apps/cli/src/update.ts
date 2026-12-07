/**
 * Self-update: an installed CLI checks its server's /kban.version at most once a day and, when the
 * server has a newer version, downloads it, checks its signature, and replaces its own file the way
 * the installer does.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cliReleasePath } from "@kban/shared/cli-version";
import { verifyRelease } from "./signature";

/**
 * The public half of the key the deploy signs releases with (base64, raw 32-byte Ed25519; see ./signature.ts).
 * Empty until a key is made: until then this copy refuses every update.
 */
export const UPDATE_PUBLIC_KEY: string = "OD7Z1FCa2g6jSO9EzdzkuqAt7DhT0smbUpXlljlb7pM=";

/**
 * The placeholder the Worker replaces with its origin when serving /kban.js. Built in pieces so that
 * this line isn't itself replaced, in the copy the Worker serves.
 */
export const ORIGIN_PLACEHOLDER = ["__KANBAN", "ORIGIN__"].join("_");

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 3000;

/** True if version `a` (e.g. "1.10.0") is newer than `b`. Anything unparseable is never newer. */
export function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v.trim()) ? v.trim().split(".").map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/** Whether to check automatically: never when turned off, in CI, or within a day of the last check. */
export function shouldAutoCheck(env: Record<string, string | undefined>, lastCheck: number | null, now: number): boolean {
  if (env.KBAN_NO_UPDATE || env.KANBAN_NO_UPDATE || env.CI) return false;
  return lastCheck === null || now - lastCheck >= CHECK_INTERVAL_MS || now < lastCheck;
}

function stampPath(env: Record<string, string | undefined>): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "kban", "last-update-check");
}

export function readLastCheck(env: Record<string, string | undefined>): number | null {
  try {
    const n = Number(readFileSync(stampPath(env), "utf8").trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeLastCheck(env: Record<string, string | undefined>, now: number) {
  try {
    const path = stampPath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${now}\n`);
  } catch {
    // Not being able to record the check only means checking again next time.
  }
}

async function fetchBody(url: string, version: string): Promise<Response> {
  const res = await fetch(url, { headers: { "User-Agent": `kban-cli/${version}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Updates only come over https, or plain http from this machine for development. */
export function checkOrigin(origin: string) {
  const url = new URL(origin);
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname)) return;
  throw new Error(`won't update from ${origin}: updates need https`);
}

/**
 * Downloads `version` of the CLI from `origin` and checks its signature against `publicKey` before
 * anything runs it. Returns the script as the server's /kban.js would serve it, origin filled in.
 */
export async function downloadRelease(origin: string, version: string, current: string, publicKey: string): Promise<string> {
  checkOrigin(origin);
  if (!publicKey) throw new Error("this copy of kban has no key to check updates with");
  // `version` is used in a URL, so only accept a plain version number.
  if (!/^\d+(\.\d+)*$/.test(version)) throw new Error(`the server advertised an odd version (${JSON.stringify(version)})`);
  const url = `${origin}${cliReleasePath(version)}`;
  const [script, signature] = await Promise.all([
    fetchBody(url, current).then(async (res) => new Uint8Array(await res.arrayBuffer())),
    fetchBody(`${url}.sig`, current).then((res) => res.text()),
  ]);
  if (!verifyRelease(version, script, signature, publicKey)) throw new Error(`the download from ${url} isn't signed by kban's release key`);
  const text = new TextDecoder().decode(script);
  if (!text.startsWith("#!")) throw new Error(`the download from ${url} doesn't look like the CLI`);
  return text.replaceAll(ORIGIN_PLACEHOLDER, origin);
}

/**
 * The CLI was renamed from kanban to kban. The installer now installs kban with kanban as an alias; a copy
 * installed before that is a file called kanban, so give it the new name too.
 */
export function addNewName(path: string) {
  if (basename(path) !== "kanban") return;
  const alias = join(dirname(path), "kban");
  try {
    if (!existsSync(alias)) symlinkSync("kanban", alias);
  } catch {
    // The kanban command keeps working without it.
  }
}

export type UpdateResult = { updated: false; latest: string } | { updated: true; from: string; to: string; path: string };

/** Downloads the CLI from `origin` over the running script if the server has a newer, correctly signed version. */
export async function selfUpdate(
  origin: string,
  current: string,
  env: Record<string, string | undefined>,
  publicKey = UPDATE_PUBLIC_KEY,
): Promise<UpdateResult> {
  checkOrigin(origin);
  writeLastCheck(env, Date.now());
  const latest = (await (await fetchBody(`${origin}/kban.version`, current)).text()).trim();
  if (!isNewer(latest, current)) return { updated: false, latest };

  const script = process.argv[1];
  if (!script) throw new Error("can't tell where this CLI is installed");
  const path = realpathSync(script);
  const download = await downloadRelease(origin, latest, current, publicKey);
  // Keep this file's shebang, which the installer pointed at the runtime that's available.
  const shebang = readFileSync(path, "utf8").split("\n", 1)[0]!;
  const next = `${shebang}\n${download.slice(download.indexOf("\n") + 1)}`;

  const tmp = `${path}.update-${process.pid}`;
  try {
    writeFileSync(tmp, next);
    chmodSync(tmp, 0o755);
    // Check the new copy runs, and is the version it was signed as, before replacing anything.
    const check = spawnSync(process.execPath, [tmp, "--version"], { encoding: "utf8", timeout: 10_000, env: { ...env, KBAN_NO_UPDATE: "1" } });
    if (check.status !== 0) throw new Error(`the downloaded CLI failed to run: ${(check.stderr || check.stdout || "").trim()}`);
    if (check.stdout.trim() !== `kban ${latest}`) throw new Error(`the downloaded CLI says it's ${JSON.stringify(check.stdout.trim())}, not kban ${latest}`);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  addNewName(path);
  return { updated: true, from: current, to: latest, path };
}
