import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_MICROSOFT_TENANT_MODE,
  browserSignInProviders,
  connectorSignIn,
  isConsumersOnlyMicrosoftTenant,
  isValidMicrosoftTenantId,
  normalizeMicrosoftTenantId,
  readGoogleClientSecret,
  resolveMicrosoftDesktopConfiguration,
  resolveMicrosoftEnvConfiguration,
  resolveMicrosoftSignInTenant,
  supportsPersonalMicrosoftAccounts,
} from "../src/main/connector-auth.js";

test("fresh Microsoft desktop sign-in uses Teyrin's work and school registration with explicit override precedence", () => {
  const builtin = resolveMicrosoftDesktopConfiguration(undefined, {});
  assert.equal(builtin?.source, "builtin");
  assert.equal(builtin?.tenantId, "organizations");
  const clientId = "11111111-1111-4111-8111-111111111111";
  const env = { TEYRIN_MICROSOFT_CLIENT_ID: clientId };
  assert.deepEqual(resolveMicrosoftDesktopConfiguration(undefined, env), {
    clientId,
    tenantId: "common",
    source: "env",
  });
  const saved = { clientId, tenantId: "consumers" };
  assert.deepEqual(resolveMicrosoftDesktopConfiguration(saved, env), {
    ...saved,
    source: "custom",
  });
  assert.equal(
    resolveMicrosoftDesktopConfiguration(undefined, {
      TEYRIN_MICROSOFT_CLIENT_ID: "invalid",
    }),
    undefined,
  );
  assert.equal(
    resolveMicrosoftDesktopConfiguration(undefined, {
      TEYRIN_MICROSOFT_TENANT_ID: "consumers",
    }),
    undefined,
  );
});

test("providers that need no registration can always sign in through a browser", () => {
  // Microsoft has its own delegated flow, and Notion's authorisation server
  // offers dynamic client registration, so neither waits on Teyrin.
  assert.equal(connectorSignIn("microsoft", {}).kind, "browser");
  assert.equal(connectorSignIn("notion", {}).kind, "dynamic");
  const google = connectorSignIn("google", {});
  assert.equal(google.kind, "browser");
  assert.match(
    google.kind === "browser" ? (google.clientId ?? "") : "",
    /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/u,
  );
});

test("a provider with no registered application says so rather than pretending", () => {
  for (const provider of ["cloudflare", "sentry", "supabase"] as const) {
    const method = connectorSignIn(provider, {});
    assert.equal(method.kind, "token", provider);
    assert.match(
      method.kind === "token" ? method.reason : "",
      /has not registered an application/,
    );
  }
});

test("a registered client identifier enables browser sign-in", () => {
  const method = connectorSignIn("github", {
    TEYRIN_GITHUB_CLIENT_ID: "Iv1.publicclient",
  });
  // GitHub's device flow is the right browser sign-in for a desktop app: the
  // user authorises in their own browser and no secret is needed.
  assert.equal(method.kind, "device");
  assert.equal(
    method.kind === "device" ? method.clientId : "",
    "Iv1.publicclient",
  );

  assert.equal(
    connectorSignIn("cloudflare", { TEYRIN_CLOUDFLARE_CLIENT_ID: "cf-public" })
      .kind,
    "browser",
  );
});

test("a malformed client identifier fails closed instead of being sent", () => {
  const method = connectorSignIn("github", {
    TEYRIN_GITHUB_CLIENT_ID: "not a valid id",
  });
  assert.equal(method.kind, "unavailable");
});

test("a registered application ships its public identifier", () => {
  // GitHub is registered, so a build with no environment override still signs
  // in through the browser. The identifier is public by definition: a client
  // with a secret would not be a public client.
  const method = connectorSignIn("github", {});
  assert.equal(method.kind, "device");
  assert.ok(method.kind === "device" && method.clientId.length > 0);
});

test("the browser sign-in set reflects what a build can actually do", () => {
  assert.deepEqual(browserSignInProviders({}), [
    "github",
    "google",
    "microsoft",
    "notion",
  ]);
  assert.deepEqual(
    browserSignInProviders({ TEYRIN_CLOUDFLARE_CLIENT_ID: "cf-public" }),
    ["cloudflare", "github", "google", "microsoft", "notion"],
  );
});

test("readGoogleClientSecret reads optional env secret without leaking it into connectorSignIn", () => {
  const secretValue = ["GOCSPX", "envTestSecret123456"].join("-");
  assert.equal(readGoogleClientSecret({}), undefined);
  assert.equal(
    readGoogleClientSecret({ TEYRIN_GOOGLE_CLIENT_SECRET: "   " }),
    undefined,
  );
  assert.equal(
    readGoogleClientSecret({ TEYRIN_GOOGLE_CLIENT_SECRET: ` ${secretValue} ` }),
    secretValue,
  );
  assert.throws(
    () =>
      readGoogleClientSecret({
        TEYRIN_GOOGLE_CLIENT_SECRET: "bad space",
      }),
    /client secret/u,
  );
  const signIn = connectorSignIn("google", {
    TEYRIN_GOOGLE_CLIENT_SECRET: secretValue,
    TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET: secretValue,
  });
  assert.doesNotMatch(
    JSON.stringify(signIn),
    /envTestSecret123456/u,
    "connectorSignIn is exposed to the renderer and must never carry client secrets",
  );

  // TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET takes precedence over legacy TEYRIN_GOOGLE_CLIENT_SECRET.
  const primarySecret = ["GOCSPX", "primaryOAuthEnv99999"].join("-");
  assert.equal(
    readGoogleClientSecret({
      TEYRIN_GOOGLE_CLIENT_SECRET: secretValue,
      TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET: primarySecret,
    }),
    primarySecret,
  );
});

test("readGoogleClientSecret falls back to build-time google-oauth.json while env overrides win", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "teyrin-google-oauth-"));
  const bundledFilePath = join(dir, "google-oauth.json");
  const bundledSecret = ["GOCSPX", "bundledReleaseSecret123"].join("-");
  const envSecret = ["GOCSPX", "overrideEnvSecret456"].join("-");
  try {
    writeFileSync(
      bundledFilePath,
      JSON.stringify({ schemaVersion: 1, clientSecret: bundledSecret }),
    );
    assert.equal(
      readGoogleClientSecret({}, { bundledFilePath }),
      bundledSecret,
    );
    assert.equal(
      readGoogleClientSecret(
        { TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET: envSecret },
        { bundledFilePath },
      ),
      envSecret,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Microsoft tenant helpers support personal (common/consumers) and work/school (organizations/UUID) modes", () => {
  const sampleClientId = "aebb4ecb-bfd0-475b-bf96-cb3f31c2aa2b";
  const sampleTenantUuid = "94f04bd5-b345-4c11-83f0-583fff0c5628";

  assert.equal(normalizeMicrosoftTenantId(" COMMON "), "common");
  assert.equal(normalizeMicrosoftTenantId("Consumers"), "consumers");
  assert.equal(normalizeMicrosoftTenantId("ORGANIZATIONS"), "organizations");
  assert.equal(normalizeMicrosoftTenantId(sampleTenantUuid), sampleTenantUuid);
  assert.equal(normalizeMicrosoftTenantId("not-a-tenant"), undefined);
  assert.equal(isValidMicrosoftTenantId("consumers"), true);
  assert.equal(isValidMicrosoftTenantId("bad_tenant"), false);

  assert.equal(supportsPersonalMicrosoftAccounts("common"), true);
  assert.equal(supportsPersonalMicrosoftAccounts("consumers"), true);
  assert.equal(supportsPersonalMicrosoftAccounts("organizations"), false);
  assert.equal(supportsPersonalMicrosoftAccounts(sampleTenantUuid), false);

  assert.equal(isConsumersOnlyMicrosoftTenant("consumers"), true);
  assert.equal(isConsumersOnlyMicrosoftTenant("common"), false);
  assert.equal(isConsumersOnlyMicrosoftTenant("organizations"), false);
  assert.equal(
    isConsumersOnlyMicrosoftTenant("9188040d-6c67-4c5b-b112-36a304b66dad"),
    true,
  );

  // Defaults to "common" when TEYRIN_MICROSOFT_CLIENT_ID is set without a tenant ID.
  assert.deepEqual(
    resolveMicrosoftEnvConfiguration({
      TEYRIN_MICROSOFT_CLIENT_ID: sampleClientId,
    }),
    { clientId: sampleClientId, tenantId: DEFAULT_MICROSOFT_TENANT_MODE },
  );
  assert.deepEqual(
    resolveMicrosoftEnvConfiguration({
      TEYRIN_MICROSOFT_CLIENT_ID: sampleClientId,
      TEYRIN_MICROSOFT_TENANT_ID: "consumers",
    }),
    { clientId: sampleClientId, tenantId: "consumers" },
  );
  assert.deepEqual(
    resolveMicrosoftEnvConfiguration({
      TEYRIN_MICROSOFT_CLIENT_ID: sampleClientId,
      TEYRIN_MICROSOFT_TENANT_ID: "organizations",
    }),
    { clientId: sampleClientId, tenantId: "organizations" },
  );
  assert.equal(
    resolveMicrosoftEnvConfiguration({
      TEYRIN_MICROSOFT_CLIENT_ID: sampleClientId,
      TEYRIN_MICROSOFT_TENANT_ID: "invalid-tenant",
    }),
    undefined,
  );

  // Per-sign-in tenantMode override switches cleanly while preserving work/school default.
  assert.equal(resolveMicrosoftSignInTenant("organizations"), "organizations");
  assert.equal(
    resolveMicrosoftSignInTenant("organizations", "consumers"),
    "consumers",
  );
  assert.equal(
    resolveMicrosoftSignInTenant(sampleTenantUuid, "common"),
    "common",
  );
  assert.throws(
    () => resolveMicrosoftSignInTenant("not-valid"),
    /Microsoft Tenant ID/u,
  );
});
