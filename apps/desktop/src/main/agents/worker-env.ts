/**
 * The environment a worker runs with: the app's, without variables that look like secrets. A card's
 * text becomes the worker's prompt, so a worker shouldn't hold credentials it doesn't need, such
 * as a GitHub token or a cloud account's keys. Claude Code's own credentials stay, or it couldn't run.
 */

/** Names that hold secrets: tokens, passwords, API and private keys, credentials. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|_KEY$|^KEY$/i;
/** A URL with a password in it, e.g. postgres://user:password@host/db. */
const URL_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
/** Claude Code reads its credentials from these (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, …). */
const CLAUDE_AUTH = /^(ANTHROPIC_|CLAUDE_CODE_)/;

/** Cloud credentials Claude Code needs when it runs its model through that cloud. */
function cloudAuth(env: Record<string, string | undefined>): RegExp | null {
  const parts: string[] = [];
  if (truthy(env.CLAUDE_CODE_USE_BEDROCK)) parts.push("^AWS_");
  if (truthy(env.CLAUDE_CODE_USE_VERTEX)) parts.push("^GOOGLE_", "^GCLOUD_", "^CLOUDSDK_");
  if (truthy(env.CLAUDE_CODE_USE_FOUNDRY)) parts.push("^AZURE_");
  return parts.length ? new RegExp(parts.join("|")) : null;
}

const truthy = (value: string | undefined) => !!value && !/^(0|false|no|off)?$/i.test(value.trim());

/** `env` without secret-looking variables, except those Claude Code needs to run. */
export function workerEnv(env: Record<string, string | undefined>): Record<string, string> {
  const cloud = cloudAuth(env);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const kept = CLAUDE_AUTH.test(name) || cloud?.test(name);
    if (!kept && (SECRET_NAME.test(name) || URL_WITH_PASSWORD.test(value))) continue;
    out[name] = value;
  }
  return out;
}
