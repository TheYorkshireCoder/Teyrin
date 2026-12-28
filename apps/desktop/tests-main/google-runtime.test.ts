import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  GOOGLE_OAUTH_ERROR_MESSAGES,
  GOOGLE_OAUTH_GUIDANCE,
  GOOGLE_WORKSPACE_SERVICES_V1,
  GoogleDesktopRuntime,
  GoogleOAuthClientConfigStore,
  approvedGrantedScopes,
  classifyGoogleOAuthError,
  formatGoogleClientIdPreview,
  getUnifiedGoogleWorkspaceScopes,
  type GoogleOAuthEncryption,
} from "../src/main/google-runtime.js";
import { startLoopbackOAuthReceiver } from "../src/main/oauth-callback.js";

const DEFAULT_CLIENT_ID =
  "783903680599-a9iptv0olfstc4vml78sjfdt4o54hiqe.apps.googleusercontent.com";
const CUSTOM_CLIENT_ID =
  "111222333444-customdesktopclient999.apps.googleusercontent.com";
const TEST_SECRET = ["GOCSPX", "desktopSecretValue98765"].join("-");

function mockEncryption(available = true): GoogleOAuthEncryption {
  return {
    available: () => available,
    decrypt: (encrypted: Buffer) => {
      const text = encrypted.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("corrupt ciphertext");
      return Buffer.from(text.slice(4), "base64").toString("utf8");
    },
    encrypt: (plaintext: string) =>
      Buffer.from(
        `enc:${Buffer.from(plaintext, "utf8").toString("base64")}`,
        "utf8",
      ),
  };
}

function memoryPrincipalState() {
  const store = new Map<string, unknown>();
  return {
    load: <T>(resource: string) => store.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      store.set(resource, structuredClone(payload));
    },
  };
}

test("classifyGoogleOAuthError maps invalid_client and missing client_secret to actionable Desktop guidance", () => {
  const secretLeak = ["GOCSPX", "shouldNeverLeak123456"].join("-");
  const invalidClientErr = Object.assign(new Error("Request failed"), {
    response: {
      data: {
        error: "invalid_client",
        error_description: `Unauthorized for client_secret=${secretLeak}`,
      },
    },
  });
  const classified = classifyGoogleOAuthError(invalidClientErr, [secretLeak]);
  assert.equal(classified.message, GOOGLE_OAUTH_ERROR_MESSAGES.invalidClient);
  assert.doesNotMatch(classified.message, /shouldNeverLeak123456/u);

  const missingSecretErr = Object.assign(new Error("400 Bad Request"), {
    response: {
      data: {
        error: "invalid_request",
        error_description: "client_secret is missing.",
      },
    },
  });
  assert.equal(
    classifyGoogleOAuthError(missingSecretErr).message,
    GOOGLE_OAUTH_ERROR_MESSAGES.invalidClient,
  );
});

test("classifyGoogleOAuthError maps access_denied, redirect_uri_mismatch, invalid_grant, and missing refresh_token", () => {
  assert.equal(
    classifyGoogleOAuthError({
      response: { data: { error: "access_denied" } },
    }).message,
    GOOGLE_OAUTH_ERROR_MESSAGES.accessDenied,
  );
  assert.equal(
    classifyGoogleOAuthError({
      response: { data: { error: "redirect_uri_mismatch" } },
    }).message,
    GOOGLE_OAUTH_ERROR_MESSAGES.redirectUriMismatch,
  );
  assert.equal(
    classifyGoogleOAuthError({
      response: { data: { error: "invalid_grant" } },
    }).message,
    GOOGLE_OAUTH_ERROR_MESSAGES.invalidGrant,
  );
  assert.equal(
    classifyGoogleOAuthError({
      code: "missing_refresh_token",
      message: "missing_refresh_token",
    }).message,
    GOOGLE_OAUTH_ERROR_MESSAGES.missingRefreshToken,
  );
});

test("classifyGoogleOAuthError surfaces allowlisted OAuth codes while scrubbing tokens and raw bodies", () => {
  const fakeAccessToken = ["ya29", "a0AfH6SMBverySensitiveToken999"].join(".");
  const fakeRefreshToken = ["1//0g", "VerySensitiveRefreshToken12345"].join("");
  const unauthorized = Object.assign(
    new Error(
      `Raw server response with Bearer ${fakeAccessToken} and refresh_token=${fakeRefreshToken}`,
    ),
    {
      response: {
        data: {
          error: "unauthorized_client",
          error_description: `Client not allowed; token=${fakeAccessToken}`,
        },
      },
    },
  );
  const classified = classifyGoogleOAuthError(unauthorized, [
    fakeAccessToken,
    fakeRefreshToken,
  ]);
  assert.equal(
    classified.message,
    "Google sign-in failed (unauthorized_client). Return to Teyrin and try again.",
  );
  assert.doesNotMatch(classified.message, /Sensitive/u);
  assert.doesNotMatch(classified.message, /ya29/u);
  assert.doesNotMatch(classified.message, /1\/\/0g/u);

  const serverError = classifyGoogleOAuthError({
    response: { data: { error: "server_error" } },
  });
  assert.equal(
    serverError.message,
    "Google sign-in failed (server_error). Return to Teyrin and try again.",
  );

  // Unknown non-allowlisted error never leaks raw details or secrets.
  const unknown = classifyGoogleOAuthError(
    new Error(`Unexpected failure with ${TEST_SECRET} and raw stack body`),
    [TEST_SECRET],
  );
  assert.equal(unknown.message, GOOGLE_OAUTH_ERROR_MESSAGES.generic);
  assert.doesNotMatch(unknown.message, /desktopSecretValue98765/u);
  assert.doesNotMatch(unknown.message, /raw stack body/u);
});

test("GoogleOAuthClientConfigStore encrypts custom client ID and secret on disk and fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-google-cfg-"));
  const filePath = join(dir, "oauth-client-config.enc");
  try {
    const store = new GoogleOAuthClientConfigStore({
      encryption: mockEncryption(true),
      path: filePath,
    });
    assert.equal(await store.load(), undefined);

    await store.save(CUSTOM_CLIENT_ID, TEST_SECRET);
    const rawDisk = readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      rawDisk,
      /desktopSecretValue98765/u,
      "client secret must never be written in plaintext on disk",
    );
    assert.doesNotMatch(
      rawDisk,
      /customdesktopclient999/u,
      "payload must be encrypted inside the v1 envelope",
    );

    const loaded = await store.load();
    assert.deepEqual(loaded, {
      clientId: CUSTOM_CLIENT_ID,
      clientSecret: TEST_SECRET,
    });

    // Unavailable encryption fails closed on save and load.
    const unavailable = new GoogleOAuthClientConfigStore({
      encryption: mockEncryption(false),
      path: filePath,
    });
    await assert.rejects(unavailable.load(), /secure storage is unavailable/iu);
    await assert.rejects(
      unavailable.save(CUSTOM_CLIENT_ID, TEST_SECRET),
      /secure storage is unavailable/iu,
    );

    await store.clear();
    assert.equal(await store.load(), undefined);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("GoogleDesktopRuntime configureOAuthClient persists encrypted custody and never exposes secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-google-rt-"));
  const scope = {
    tenantId: "local_tenant",
    userId: "owner",
    workspaceId: "ws_google_oauth",
  };
  const encryption = mockEncryption(true);
  const principalState = memoryPrincipalState();
  let runtime: GoogleDesktopRuntime | undefined;
  let restarted: GoogleDesktopRuntime | undefined;
  try {
    runtime = await GoogleDesktopRuntime.create(
      dir,
      scope,
      principalState,
      DEFAULT_CLIENT_ID,
      { encryption, env: {} },
    );

    const initial = runtime.oauthConfigStatus();
    assert.equal(initial.hasCustomClientId, false);
    assert.equal(initial.hasClientSecret, false);
    assert.equal(
      initial.clientIdPreview,
      formatGoogleClientIdPreview(DEFAULT_CLIENT_ID),
    );

    const configured = await runtime.configureOAuthClient(
      CUSTOM_CLIENT_ID,
      TEST_SECRET,
    );
    assert.equal(configured.hasCustomClientId, true);
    assert.equal(configured.hasClientSecret, true);
    assert.equal(
      configured.clientIdPreview,
      formatGoogleClientIdPreview(CUSTOM_CLIENT_ID),
    );
    assert.doesNotMatch(
      JSON.stringify(configured),
      /desktopSecretValue98765/u,
      "oauthConfigStatus must never leak the client secret",
    );

    await assert.rejects(
      runtime.configureOAuthClient("not-a-google-client-id", TEST_SECRET),
      /client identifier is invalid/u,
    );
    await assert.rejects(
      runtime.configureOAuthClient(CUSTOM_CLIENT_ID, "bad secret with spaces"),
      /client secret is invalid/u,
    );

    runtime.close();
    runtime = undefined;

    // Reloading from disk restores the custom clientId & secret securely.
    restarted = await GoogleDesktopRuntime.create(
      dir,
      scope,
      principalState,
      DEFAULT_CLIENT_ID,
      { encryption, env: {} },
    );
    const reloadedStatus = restarted.oauthConfigStatus();
    assert.equal(reloadedStatus.hasCustomClientId, true);
    assert.equal(reloadedStatus.hasClientSecret, true);
    assert.equal(
      reloadedStatus.clientIdPreview,
      formatGoogleClientIdPreview(CUSTOM_CLIENT_ID),
    );
    assert.doesNotMatch(
      JSON.stringify(reloadedStatus),
      /desktopSecretValue98765/u,
    );

    // Clearing the secret removes it while keeping the custom clientId.
    const withoutSecret =
      await restarted.configureOAuthClient(CUSTOM_CLIENT_ID);
    assert.equal(withoutSecret.hasCustomClientId, true);
    assert.equal(withoutSecret.hasClientSecret, false);
  } finally {
    runtime?.close();
    restarted?.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("GoogleDesktopRuntime reads optional TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET from env, reports unified Workspace guidance, and fails fast without a secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-google-env-"));
  const scope = {
    tenantId: "local_tenant",
    userId: "owner",
    workspaceId: "ws_google_env",
  };
  let runtime: GoogleDesktopRuntime | undefined;
  let noSecretRuntime: GoogleDesktopRuntime | undefined;
  let openedExternal = false;
  try {
    runtime = await GoogleDesktopRuntime.create(
      dir,
      scope,
      memoryPrincipalState(),
      DEFAULT_CLIENT_ID,
      {
        encryption: mockEncryption(true),
        env: { TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET: TEST_SECRET },
      },
    );
    const status = runtime.oauthConfigStatus();
    assert.equal(status.hasCustomClientId, false);
    assert.equal(status.hasClientSecret, true);
    assert.equal(status.readyForSignIn, true);
    assert.deepEqual(status.includedServices, GOOGLE_WORKSPACE_SERVICES_V1);
    assert.equal(status.setupGuidance, undefined);
    assert.match(status.testingModeNotice ?? "", /7 days/u);
    assert.match(status.testingModeNotice ?? "", /Production/u);
    assert.doesNotMatch(JSON.stringify(status), /desktopSecretValue98765/u);

    // Without a Desktop Client Secret, status explains setup clearly and connect() fails fast before opening a browser.
    noSecretRuntime = await GoogleDesktopRuntime.create(
      dir,
      { ...scope, workspaceId: "ws_google_nosecret" },
      memoryPrincipalState(),
      DEFAULT_CLIENT_ID,
      {
        encryption: mockEncryption(true),
        env: {},
        openExternal: async () => {
          openedExternal = true;
        },
      },
    );
    const missingStatus = noSecretRuntime.oauthConfigStatus();
    assert.equal(missingStatus.hasClientSecret, false);
    assert.equal(missingStatus.readyForSignIn, false);
    assert.equal(
      missingStatus.setupGuidance,
      GOOGLE_OAUTH_GUIDANCE.missingClientSecret,
    );
    await assert.rejects(
      noSecretRuntime.connect(),
      /TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET/u,
    );
    assert.equal(openedExternal, false);

    // Unified scope builder combines Gmail, Calendar, and Drive without duplicates.
    const unified = getUnifiedGoogleWorkspaceScopes({
      GOOGLE_SCOPES: {
        calendar: "https://www.googleapis.com/auth/calendar.readonly",
        drive: "https://www.googleapis.com/auth/drive.readonly",
        gmail: "https://www.googleapis.com/auth/gmail.readonly",
        identity: "openid email profile",
      },
      GOOGLE_WRITE_SCOPES: {
        calendarEvents: "https://www.googleapis.com/auth/calendar.events",
        gmailCompose: "https://www.googleapis.com/auth/gmail.compose",
      },
    });
    assert.ok(
      unified.includes("https://www.googleapis.com/auth/gmail.readonly"),
    );
    assert.ok(
      unified.includes("https://www.googleapis.com/auth/calendar.readonly"),
    );
    assert.ok(
      unified.includes("https://www.googleapis.com/auth/drive.readonly"),
    );
    assert.equal(unified.length, new Set(unified).size);

    // Testing-mode 7-day token expiry guidance surfaces on expired/revoked refresh tokens.
    const expiredRefresh = classifyGoogleOAuthError(
      new Error("Token has been expired or revoked."),
    );
    assert.equal(
      expiredRefresh.message,
      GOOGLE_OAUTH_ERROR_MESSAGES.invalidGrant,
    );
    assert.match(expiredRefresh.message, /7 days/u);
    assert.match(expiredRefresh.message, /Production/u);
  } finally {
    runtime?.close();
    noSecretRuntime?.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("approvedGrantedScopes supports granular subsets and filters unapproved extra scopes", () => {
  const gmailOnly = approvedGrantedScopes(
    "openid email https://www.googleapis.com/auth/gmail.readonly",
  );
  assert.deepEqual(gmailOnly, [
    "email",
    "https://www.googleapis.com/auth/gmail.readonly",
    "openid",
  ]);

  const withExtraIncrementalScope = approvedGrantedScopes(
    "openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/youtube.readonly",
  );
  assert.deepEqual(withExtraIncrementalScope, [
    "email",
    "https://www.googleapis.com/auth/drive.readonly",
    "openid",
  ]);

  assert.throws(
    () =>
      approvedGrantedScopes(
        "openid email https://www.googleapis.com/auth/drive",
      ),
    /outside Teyrin's approved Workspace policy/,
  );
  assert.throws(
    () =>
      approvedGrantedScopes("https://www.googleapis.com/auth/gmail.readonly"),
    /outside Teyrin's approved Workspace policy/,
  );
});

test("startLoopbackOAuthReceiver renders HTML-escaped formatError details on failure", async () => {
  const receiver = await startLoopbackOAuthReceiver({
    formatError: (error) =>
      error instanceof Error ? error.message : "Fallback error.",
    host: "127.0.0.1",
    isExpectedTerminalState: (state) => state === "ok-state",
    onCallback: async () => {
      throw new Error(`Google requires a <Client Secret> & "Desktop" sign-in.`);
    },
    path: "/oauth/callback",
    port: 0,
  });
  try {
    const response = await fetch(
      `${receiver.redirectUri}?code=test-code&state=ok-state`,
    );
    assert.equal(response.status, 400);
    const html = await response.text();
    assert.match(
      html,
      /Google requires a &lt;Client Secret&gt; &amp; &quot;Desktop&quot; sign-in\./,
    );
    assert.equal(html.includes("<Client Secret>"), false);
  } finally {
    receiver.close();
  }
});
