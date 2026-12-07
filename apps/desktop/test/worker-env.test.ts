import { expect, test } from "bun:test";
import { workerEnv } from "../src/main/agents/worker-env";

test("workers get the app's environment without its secrets", () => {
  const env = workerEnv({
    PATH: "/usr/bin",
    HOME: "/Users/me",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_CONFIG_KEY_0: "user.name",
    GH_TOKEN: "ghp_x",
    GITHUB_TOKEN: "ghp_y",
    NPM_TOKEN: "npm_z",
    OPENAI_API_KEY: "sk-1",
    STRIPE_KEY: "sk_live",
    KBAN_KEY: "Abcdefgh12345678",
    DB_PASSWORD: "hunter2",
    SOME_SECRET: "s",
    AWS_ACCESS_KEY_ID: "AKIA",
    AWS_SECRET_ACCESS_KEY: "aws",
    AWS_SESSION_TOKEN: "t",
    GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    DATABASE_URL: "postgres://me:hunter2@db/app",
    REDIS_URL: "redis://cache:6379",
    UNSET: undefined,
  });
  expect(env).toEqual({
    PATH: "/usr/bin",
    HOME: "/Users/me",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_CONFIG_KEY_0: "user.name",
    REDIS_URL: "redis://cache:6379",
  });
});

test("Claude Code keeps the credentials it runs with", () => {
  expect(workerEnv({ ANTHROPIC_API_KEY: "a", ANTHROPIC_AUTH_TOKEN: "b", CLAUDE_CODE_OAUTH_TOKEN: "c", GH_TOKEN: "d" })).toEqual({
    ANTHROPIC_API_KEY: "a",
    ANTHROPIC_AUTH_TOKEN: "b",
    CLAUDE_CODE_OAUTH_TOKEN: "c",
  });
  // Through Bedrock it needs the AWS ones; through Vertex, Google's.
  const aws = { AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t", GOOGLE_APPLICATION_CREDENTIALS: "/g" };
  expect(workerEnv({ CLAUDE_CODE_USE_BEDROCK: "1", ...aws })).toEqual({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" });
  expect(workerEnv({ CLAUDE_CODE_USE_BEDROCK: "0", ...aws })).toEqual({ CLAUDE_CODE_USE_BEDROCK: "0" });
  expect(workerEnv({ CLAUDE_CODE_USE_VERTEX: "true", ...aws })).toEqual({ CLAUDE_CODE_USE_VERTEX: "true", GOOGLE_APPLICATION_CREDENTIALS: "/g" });
});
