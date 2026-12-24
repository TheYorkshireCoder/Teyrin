import assert from "node:assert/strict";
import test from "node:test";

import {
  DIAGNOSTIC_BUNDLE_SCHEMA_VERSION_V1,
  buildScrubbedDiagnosticBundleV1,
  scrubDiagnosticTextV1,
} from "../src/main/diagnostic-bundle.js";

test("scrubDiagnosticTextV1 redacts tokens, private keys, home paths, and emails", () => {
  const syntheticOpenAi = ["sk", "-", "live", "ABCDEF1234567890abcdef"].join(
    "",
  );
  const syntheticGithub = ["ghp", "_", "1234567890abcdef1234567890"].join("");
  const syntheticCompanion = ["tyc", "_", "abcdef1234567890xyz"].join("");
  const syntheticGoogle = ["AIza", "1234567890abcdef12345678"].join("");
  const syntheticBearer = ["Bearer", " ", "eyJhbGciOiJIUzI1NiJ9.payload"].join(
    "",
  );
  const syntheticPem = [
    "-----BEGIN ",
    "RSA PRIVATE KEY-----\nMIIEfakekeydata\n-----END ",
    "RSA PRIVATE KEY-----",
  ].join("");

  const sample = [
    `key=${syntheticOpenAi}`,
    `gh=${syntheticGithub}`,
    `ty=${syntheticCompanion}`,
    `g=${syntheticGoogle}`,
    `auth=${syntheticBearer}`,
    syntheticPem,
    "mac=/Users/alice/Developer/Teyrin",
    "win=C:\\Users\\bob\\Documents\\notes.txt",
    "email=owner@example-company.co.uk",
  ].join(" ");

  const scrubbed = scrubDiagnosticTextV1(sample);
  assert.equal(scrubbed.includes(syntheticOpenAi), false);
  assert.equal(scrubbed.includes(syntheticGithub), false);
  assert.equal(scrubbed.includes(syntheticCompanion), false);
  assert.equal(scrubbed.includes(syntheticGoogle), false);
  assert.equal(scrubbed.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(scrubbed.includes("MIIEfakekeydata"), false);
  assert.equal(scrubbed.includes("/Users/alice"), false);
  assert.equal(scrubbed.includes("C:\\Users\\bob"), false);
  assert.equal(scrubbed.includes("owner@example-company.co.uk"), false);
  assert.match(scrubbed, /\/Users\/<redacted>/);
  assert.match(scrubbed, /C:\\Users\\<redacted>/);
  assert.match(scrubbed, /<redacted-private-key>/);
  assert.match(scrubbed, /<redacted-email>/);
});

test("buildScrubbedDiagnosticBundleV1 strips forbidden chat/secret fields and marks opt-in local-only", () => {
  const syntheticToken = ["sk", "-", "ant-", "1234567890abcdef123456"].join("");
  const inputWithExtras = {
    appVersion: "0.1.0",
    arch: "arm64",
    chatHistory: ["private conversation text"],
    electronVersion: "43.9.1",
    featureFlags: { shadowMode: true },
    fileContents: ["secret document"],
    generatedAt: "2026-12-20T08:00:00.000Z",
    nodeVersion: "24.0.0",
    platform: "darwin" as const,
    providersSummary: [
      {
        id: "claude-cli",
        kind: "subscription" as const,
        modelCount: 4,
        status: "ready",
      },
    ],
    recentErrors: [
      `Failed auth with ${syntheticToken} for /Users/developer/repo`,
    ],
    runtimeMetrics: {
      electronLaunchMs: 1520.34,
      mainRssMb: 241.42,
      messages: ["must be stripped"],
    },
    secrets: { apiKey: syntheticToken },
    workspaceCount: 3,
  };

  const bundle = buildScrubbedDiagnosticBundleV1(inputWithExtras);
  const serialised = JSON.stringify(bundle);
  assert.equal(bundle.schemaVersion, DIAGNOSTIC_BUNDLE_SCHEMA_VERSION_V1);
  assert.equal(bundle.optInLocalOnly, true);
  assert.equal(bundle.telemetrySent, false);
  assert.equal(bundle.includesChatOrFileBodies, false);
  assert.equal(serialised.includes("private conversation text"), false);
  assert.equal(serialised.includes("secret document"), false);
  assert.equal(serialised.includes("must be stripped"), false);
  assert.equal(serialised.includes(syntheticToken), false);
  assert.equal(serialised.includes("/Users/developer"), false);
});
