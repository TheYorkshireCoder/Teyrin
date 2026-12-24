import assert from "node:assert/strict";
import test from "node:test";

import {
  assertSecureKeyEntrySecret,
  assertSecureKeyEntryValue,
  createSecureKeyEntryMarkup,
} from "../src/main/secure-key-entry.js";

test("validates a bounded single-line provider key", () => {
  assert.equal(
    assertSecureKeyEntryValue("  tvly-123456789  "),
    "tvly-123456789",
  );
  assert.throws(() => assertSecureKeyEntryValue("short"), /valid API key/);
  assert.throws(
    () => assertSecureKeyEntryValue("key with space"),
    /valid API key/,
  );
  assert.throws(
    () => assertSecureKeyEntryValue("x".repeat(2049)),
    /valid API key/,
  );
});

test("builds a static isolated key-entry document", () => {
  const markup = createSecureKeyEntryMarkup({
    label: "Tavily research",
    target: "tavily",
  });

  assert.match(markup, /default-src 'none'/);
  assert.match(markup, /connect-src 'none'/);
  assert.match(markup, /type="password"/);
  assert.doesNotMatch(markup, /<script/i);
  assert.doesNotMatch(markup, /https?:\/\//i);
});

test("shows the exact approved generic destination without allowing markup injection", () => {
  const markup = createSecureKeyEntryMarkup({
    configuration: {
      host: "gateway.example.test",
      model: "model-v1",
      path: "/v1/chat/completions",
    },
    label: "custom provider",
    target: "generic",
  });

  assert.match(markup, /gateway\.example\.test\/v1\/chat\/completions/);
  assert.match(markup, /model-v1/);
  assert.doesNotMatch(markup, /<script/i);
});

test("shows an exact main-bound developer resource before a credential is saved", () => {
  const markup = createSecureKeyEntryMarkup({
    label: "Supabase personal access token",
    resource: {
      identifier: "project_alpha-42",
      label: "Supabase project",
    },
    target: "supabase",
  });

  assert.match(markup, /Supabase project/);
  assert.match(markup, /project_alpha-42/);
  assert.doesNotMatch(markup, /<script/i);
});

test("app passwords and passphrases keep their spaces but stay single-line", () => {
  assert.equal(
    assertSecureKeyEntrySecret(
      { secretKind: "password" },
      "abcd efgh ijkl mnop",
    ),
    "abcd efgh ijkl mnop",
  );
  assert.throws(
    () => assertSecureKeyEntrySecret({ secretKind: "password" }, "   "),
    /valid password/,
  );
  assert.throws(
    () => assertSecureKeyEntrySecret({ secretKind: "password" }, "a\nb"),
    /valid password/,
  );
  // Tokens keep the stricter API-key rules by default.
  assert.throws(
    () => assertSecureKeyEntrySecret({}, "key with space"),
    /valid API key/,
  );
});

test("a passphrase window asks twice and escapes its main-written heading", () => {
  const markup = createSecureKeyEntryMarkup({
    confirmValue: true,
    fieldLabel: "Backup passphrase",
    heading: "Unlock <backup>",
    label: "Backup passphrase",
    secretKind: "password",
    target: "backup_passphrase",
  });

  assert.match(markup, /id="secure-key-confirm"/);
  assert.match(markup, /Confirm backup passphrase/);
  assert.match(markup, /Unlock &lt;backup&gt;/);
  assert.doesNotMatch(markup, /<backup>/);
  assert.doesNotMatch(markup, /<script/i);
});
