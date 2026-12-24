import assert from "node:assert/strict";
import test from "node:test";

import { isSecretEnvEntry, withoutSecretEnv } from "../src/main/secret-env.js";

test("credential variables are dropped by name or by value", () => {
  const env = withoutSecretEnv({
    ANTHROPIC_API_KEY: ["sk", "ant", "x".repeat(20)].join("-"),
    STRIPE_KEY: "rk_live_abc",
    SENTRY_DSN: "https://abc@o1.ingest.sentry.io/1",
    DATABASE_URL: "postgres://app:hunter2@db.internal:5432/app",
    REDIS_URL: "redis://localhost:6379",
    LEGACY_VALUE: ["ghp", "a".repeat(36)].join("_"),
    DEPLOY_KEY_PEM: ["-----BEGIN", "OPENSSH PRIVATE KEY-----\nabc"].join(" "),
    TEYRIN_INTERNAL: "1",
    GITHUB_TOKEN: "x",
    HTTPS_PROXY: "http://me:secret@proxy:8080",
    PATH: "/usr/bin:/bin",
    HOME: "/Users/me",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    NODE_ENV: "test",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "HOME",
    "NODE_ENV",
    "PATH",
    "REDIS_URL",
    "SSH_AUTH_SOCK",
  ]);
});

test("ordinary variables are not mistaken for credentials", () => {
  for (const [name, value] of [
    ["KEYBOARD_LAYOUT", "gb"],
    ["MONKEY_COUNT", "3"],
    ["SKIP_TESTS", "0"],
    ["LANG", "en_GB.UTF-8"],
    ["API_URL", "https://api.example.com/v1"],
    ["GIT_SSH_URL", "ssh://git@github.com/acme/repo.git"],
  ] as const) {
    assert.equal(isSecretEnvEntry(name, value), false, name);
  }
});

test("L1: scrubs DYLD_INSERT_LIBRARIES, single-credential URLs, and additional provider prefixes", () => {
  const env = withoutSecretEnv({
    AWS_SESSION_TOKEN: "tok",
    BRAVE_SEARCH_KEY: "b",
    CLOUDFLARE_ACCOUNT_ID: "acc",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    EXA_SEARCH: "e",
    GOOGLE_API_KEY: "g",
    GROQ_MODEL_KEY: "gr",
    HF_HOME_TOKEN: "hf",
    HTTP_PROXY: "https://token123@proxy.example.com:8443",
    REMOTE_URL: "https://ghp_secret@github.com/org/repo.git",
    SAFE_VAR: "hello",
    SUPABASE_URL_TOKEN: "sb",
    XAI_ENDPOINT_AUTH: "x",
  });
  assert.deepEqual(Object.keys(env), ["SAFE_VAR"]);
});
