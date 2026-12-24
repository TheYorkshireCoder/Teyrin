import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  assertConnectorManifestV2,
  type CanonicalScopeV2,
  type ConnectionProfileV1,
  type DeniedDeveloperCapabilityV1,
} from "@teyrin/contracts";

import {
  SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1,
  SENTRY_CONNECTOR_MANIFEST_V2,
  SentryConnector,
  type SentryFetchImplementation,
  type SentrySecretBroker,
} from "./index.js";

const scope: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "work_workspace",
};
const token = ["sentry", "fixture", "credential"].join("_");
const NOW = new Date("2030-02-01T12:00:00.000Z");

class FixtureBroker implements SentrySecretBroker {
  readonly stored = new Map<string, string>();

  async issueSentryAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{ readonly accessToken: string }> {
    const accessToken = this.stored.get(input.connectionId);
    if (!accessToken) throw new Error("missing credential");
    return { accessToken };
  }

  async revokeSentryCredential(connectionId: string): Promise<void> {
    this.stored.delete(connectionId);
  }

  async storeSentryCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }): Promise<void> {
    this.stored.set(input.connectionId, input.accessToken);
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function queuedFetch(
  responses: readonly Response[],
  urls?: string[],
): SentryFetchImplementation {
  let index = 0;
  return async (input) => {
    urls?.push(input);
    const next = responses[index++];
    if (!next) throw new Error(`unexpected request ${index}: ${input}`);
    return next;
  };
}

function connector(
  broker: SentrySecretBroker,
  fetchImplementation: SentryFetchImplementation,
): SentryConnector {
  return new SentryConnector({
    fetchImplementation,
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
}

test("the compiled manifest permits reads only and denies every mutation", () => {
  const manifest = SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1;
  assert.equal(
    manifest.allowedMethods.every((method) => method.startsWith("sentry.")),
    true,
  );
  for (const denied of [
    "sentry.autofix",
    "sentry.issue.mutate",
    "sentry.pull_request.create",
    "secret.read",
    "arbitrary.command",
  ] satisfies readonly DeniedDeveloperCapabilityV1[]) {
    assert.equal(manifest.deniedCapabilities.includes(denied), true);
  }
  assert.equal(
    manifest.allowedMethods.some((method) =>
      /write|mutate|create/u.test(method),
    ),
    false,
  );
  assertConnectorManifestV2(SENTRY_CONNECTOR_MANIFEST_V2);
  assert.deepEqual(SENTRY_CONNECTOR_MANIFEST_V2.authModes, ["personal_token"]);
});

test("the token is stored only after the organisation read succeeds", async () => {
  const broker = new FixtureBroker();
  const urls: string[] = [];
  const result = await connector(
    broker,
    queuedFetch([jsonResponse({ name: "Teyrin Ltd", slug: "teyrin" })], urls),
  ).connectPersonalToken(token, "teyrin");

  assert.equal(urls[0], "https://sentry.io/api/0/organizations/teyrin/");
  assert.equal(broker.stored.get(result.profile.id), token);
  assert.equal(JSON.stringify(result).includes(token), false);

  // A failed organisation read must leave no credential behind.
  const rejected = new FixtureBroker();
  await assert.rejects(() =>
    connector(
      rejected,
      queuedFetch([jsonResponse({ detail: "no" }, 403)]),
    ).connectPersonalToken(token, "teyrin"),
  );
  assert.equal(rejected.stored.size, 0);
});

test("event projection keeps diagnosis and discards request, user and secret data", async () => {
  const broker = new FixtureBroker();
  const leakedKey = `sk-${"A".repeat(24)}`;
  const event = {
    // Every one of these is a real Sentry event field carrying sensitive data.
    contexts: { device: { name: "Alex's laptop" } },
    entries: [
      {
        data: {
          values: [
            {
              stacktrace: {
                frames: [
                  {
                    function: "handleRequest",
                    inApp: true,
                    lineNo: 42,
                    module: "app.server",
                    vars: { authorization: `Bearer ${leakedKey}` },
                  },
                ],
              },
              type: "TypeError",
              value: `Request failed for user alex@example.com with token ${leakedKey}`,
            },
          ],
        },
        type: "exception",
      },
    ],
    eventID: "e".repeat(32),
    extra: { sessionCookie: "abc123" },
    platform: "node",
    request: {
      cookies: { session: "secret-cookie" },
      data: { password: "hunter2" },
      headers: [["Authorization", `Bearer ${leakedKey}`]],
      url: "https://app.example.com/checkout",
    },
    title: "TypeError: Request failed",
    user: { email: "alex@example.com", id: "42", ip_address: "203.0.113.7" },
  };

  const connected = await connector(
    broker,
    queuedFetch([jsonResponse({ name: "Teyrin Ltd", slug: "teyrin" })]),
  ).connectPersonalToken(token, "teyrin");

  const sentry = connector(
    broker,
    queuedFetch([
      jsonResponse([
        {
          count: "12",
          culprit: "app.server in handleRequest",
          id: "9001",
          level: "error",
          title: `TypeError: token ${leakedKey}`,
        },
      ]),
      jsonResponse([{ version: "1.2.3" }]),
      jsonResponse(event),
    ]),
  );

  const generation = await sentry.freeze({
    connection: connected.profile,
    grant: grantFor(connected.profile),
    manifest: SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1,
    permission: permissionFor(connected.profile),
  });

  const serialised = generation.entries
    .map((entry) =>
      Buffer.from(entry.payload.bytesBase64, "base64").toString("utf8"),
    )
    .join("\n");

  // Diagnosis survives.
  assert.equal(serialised.includes("TypeError"), true);
  assert.equal(serialised.includes("handleRequest"), true);
  assert.equal(serialised.includes("app.server"), true);
  assert.equal(serialised.includes("1.2.3"), true);

  // Everything that could identify a person or grant access does not.
  for (const forbidden of [
    leakedKey,
    "alex@example.com",
    "secret-cookie",
    "hunter2",
    "203.0.113.7",
    "sessionCookie",
    "checkout",
    "Alex",
  ]) {
    assert.equal(
      serialised.includes(forbidden),
      false,
      `${forbidden} must never reach evidence`,
    );
  }
  assert.equal(serialised.includes("[REDACTED]"), true);
  assert.equal(
    generation.entries.some((entry) => entry.envelope.redactions.length > 0),
    true,
  );
});

test("a revoked connection denies reads but stays revocable", async () => {
  const broker = new FixtureBroker();
  const connected = await connector(
    broker,
    queuedFetch([jsonResponse({ name: "Teyrin Ltd", slug: "teyrin" })]),
  ).connectPersonalToken(token, "teyrin");
  const sentry = connector(broker, queuedFetch([]));
  const revoked: ConnectionProfileV1 = {
    ...connected.profile,
    status: "revoked",
  };

  await assert.rejects(
    () => sentry.listProjects(revoked, "teyrin"),
    /no longer eligible/,
  );
  await sentry.revoke(revoked);
  assert.equal(broker.stored.size, 0);
});

test("malformed slugs and foreign origins fail before any request", async () => {
  const broker = new FixtureBroker();
  let calls = 0;
  const sentry = connector(broker, async () => {
    calls += 1;
    return jsonResponse({});
  });
  const profile = {
    ...(
      await connector(
        broker,
        queuedFetch([jsonResponse({ name: "Teyrin Ltd", slug: "teyrin" })]),
      ).connectPersonalToken(token, "teyrin")
    ).profile,
  };
  calls = 0;
  for (const slug of ["../etc", "Teyrin", "a".repeat(80), "has space"]) {
    await assert.rejects(() => sentry.listProjects(profile, slug));
  }
  assert.equal(calls, 0, "an invalid slug must not reach the provider");
});

function grantFor(profile: ConnectionProfileV1) {
  return {
    capabilityMethods: [
      ...SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods,
    ],
    checkedAt: NOW.toISOString(),
    classificationCeiling: "confidential" as const,
    connectionId: profile.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Teyrin API",
    grantedAt: NOW.toISOString(),
    id: "grant_sn_fixture",
    provider: "sentry" as const,
    providerParentResourceId: "teyrin",
    providerResourceId: "teyrin/api",
    resourceKind: "sentry_project" as const,
    scope,
    selectors: [],
    status: "active" as const,
  };
}

function permissionFor(profile: ConnectionProfileV1) {
  return {
    checkedAt: NOW.toISOString(),
    connectionId: profile.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    hash: "unused-in-connector-assertions",
    providerPermissions: ["project:read"],
    providerPrincipalId: "sentry_org_teyrin",
    resourceGrantId: "grant_sn_fixture",
    status: "active" as const,
  };
}
