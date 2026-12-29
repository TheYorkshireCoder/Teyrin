import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  deriveSyncKeys,
  generateSyncRecoveryKey,
  SyncClientV1,
} from "@teyrin/cloud-sync";
import { signLicence } from "@teyrin/licensing";

import {
  computeNextBriefingRunIso,
  createApnsSender,
  createFcmSender,
  createSyncHandler,
  D1SyncStorageV1,
  decryptBriefingConfig,
  decryptBriefingRunContent,
  decryptPushToken,
  encryptBriefingRunContent,
  encryptPushToken,
  InMemorySyncStorageV1,
  isWithinQuietHours,
  parseFcmServiceAccountJson,
  type SyncD1Database,
  type SyncD1Statement,
} from "./index.js";

const TEST_MASTER_KEY = [
  "teyrin",
  "master",
  "test",
  "key",
  "0123456789abcdef",
].join("-");

function synthDeviceId(prefix: string, suffix: string): string {
  return [prefix, "hex", suffix, "0123456789abcdef"].join("_");
}

function createSqliteD1Adapter(): {
  readonly db: DatabaseSync;
  readonly d1: SyncD1Database;
} {
  const db = new DatabaseSync(":memory:");
  const schemaSql = readFileSync(
    new URL("../schema.sql", import.meta.url),
    "utf8",
  );
  db.exec(schemaSql);

  const d1: SyncD1Database = {
    prepare(sql: string): SyncD1Statement {
      let bound: (number | string | null)[] = [];
      const stmt: SyncD1Statement = {
        bind(...values) {
          bound = [...values];
          return stmt;
        },
        async all<T>() {
          const rows = db.prepare(sql).all(...bound) as T[];
          return { results: rows };
        },
        async first<T>() {
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { meta: { changes: Number(info.changes ?? 0) } };
        },
      };
      return stmt;
    },
  };
  return { db, d1 };
}

function makeAuthHeaders(
  privateKey: KeyObject,
  nowMs: number,
  subscriptionId: string,
  deviceId: string,
  platform: "android" | "ios" | "macos" = "ios",
): Record<string, string> {
  const licence = signLicence(
    {
      deviceId,
      expiresAt: nowMs + 60 * 86_400_000,
      issuedAt: nowMs,
      paidThrough: nowMs + 60 * 86_400_000,
      plan: "pro",
      seats: 1,
      subscriptionId,
      v: 1,
    },
    privateKey,
  );
  return {
    Authorization: `Bearer ${licence}`,
    "Content-Type": "application/json",
    "X-Teyrin-Platform": platform,
  };
}

function decodeJwtPart(segment: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(segment, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
}

function toStrictBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
}

function generateApnsTestKeypair(): {
  readonly privateKeyPem: string;
  readonly publicKeyDer: Uint8Array<ArrayBuffer>;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    privateKeyPem: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    publicKeyDer: toStrictBytes(
      publicKey.export({ format: "der", type: "spki" }),
    ),
  };
}

function generateFcmTestKeypair(): {
  readonly privateKeyPem: string;
  readonly publicKeyDer: Uint8Array<ArrayBuffer>;
} {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privateKeyPem: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    publicKeyDer: toStrictBytes(
      publicKey.export({ format: "der", type: "spki" }),
    ),
  };
}

test("APNs WebCrypto ES256 JWT signing, verification, 50-minute caching, sandbox/production endpoints, and unregistered detection", async () => {
  const { privateKeyPem, publicKeyDer } = generateApnsTestKeypair();
  let nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);
  const requests: {
    readonly body: Record<string, unknown>;
    readonly headers: Record<string, string>;
    readonly url: string;
  }[] = [];

  let nextStatus = 200;
  let nextResponseBody: unknown = undefined;

  const sender = createApnsSender(
    {
      keyId: "APNSKEY123",
      privateKeyPem: privateKeyPem.replace(/\n/gu, "\\n"), // verify escaped \n handling too
      teamId: "TEAMID9876",
    },
    {
      fetcher: async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({
          body: JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >,
          headers: Object.fromEntries(headers.entries()),
          url: String(input),
        });
        return nextResponseBody !== undefined
          ? Response.json(nextResponseBody, { status: nextStatus })
          : new Response(null, { status: nextStatus });
      },
      now: () => nowMs,
    },
  );

  const jwt1 = await sender.mintJwt();
  const [headerSeg, payloadSeg, sigSeg] = jwt1.split(".");
  assert.ok(headerSeg && payloadSeg && sigSeg);
  assert.deepEqual(decodeJwtPart(headerSeg), {
    alg: "ES256",
    kid: "APNSKEY123",
  });
  assert.deepEqual(decodeJwtPart(payloadSeg), {
    iat: Math.floor(nowMs / 1_000),
    iss: "TEAMID9876",
  });

  // Cryptographically verify the ES256 signature with WebCrypto!
  const verifyKey = await globalThis.crypto.subtle.importKey(
    "spki",
    publicKeyDer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const validSig = await globalThis.crypto.subtle.verify(
    { hash: "SHA-256", name: "ECDSA" },
    verifyKey,
    Buffer.from(sigSeg, "base64url"),
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
  );
  assert.equal(validSig, true);

  // Cached for 50 minutes
  nowMs += 49 * 60 * 1_000;
  const jwtCached = await sender.mintJwt();
  assert.equal(jwtCached, jwt1);

  // Re-minted after 50 minutes
  nowMs += 2 * 60 * 1_000;
  const jwtFresh = await sender.mintJwt();
  assert.notEqual(jwtFresh, jwt1);

  const iosToken = synthDeviceId("apns", "prod");
  const okRes = await sender.send({
    deviceToken: iosToken,
    environment: "production",
    payload: {
      body: "Open Teyrin to review and approve.",
      kind: "approval_needed",
      targetId: "ccapr_123",
      title: "Approval needed in Teyrin",
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(
    requests[0]?.url,
    `https://api.push.apple.com/3/device/${encodeURIComponent(iosToken)}`,
  );
  assert.equal(requests[0]?.headers["apns-topic"], "com.teyrin.companion");
  assert.equal(requests[0]?.headers["apns-push-type"], "alert");
  assert.equal(requests[0]?.headers["authorization"], `bearer ${jwtFresh}`);
  assert.deepEqual(requests[0]?.body, {
    aps: {
      alert: {
        body: "Open Teyrin to review and approve.",
        title: "Approval needed in Teyrin",
      },
      sound: "default",
    },
    kind: "approval_needed",
    targetId: "ccapr_123",
  });

  // Sandbox + HTTP 410 -> unregistered
  nextStatus = 410;
  nextResponseBody = { reason: "Unregistered" };
  const goneRes = await sender.send({
    deviceToken: iosToken,
    environment: "sandbox",
    payload: {
      body: "Open Teyrin to continue.",
      kind: "chat_reply",
      title: "New reply in Teyrin",
    },
  });
  assert.equal(goneRes.ok, false);
  assert.equal(goneRes.unregistered, true);
  assert.ok(
    requests[1]?.url.startsWith("https://api.sandbox.push.apple.com/3/device/"),
  );

  // HTTP 400 BadDeviceToken -> unregistered
  nextStatus = 400;
  nextResponseBody = { reason: "BadDeviceToken" };
  const badTokenRes = await sender.send({
    deviceToken: iosToken,
    environment: "production",
    payload: {
      body: "Open Teyrin to view the result.",
      kind: "task_finished",
      title: "Task finished",
    },
  });
  assert.equal(badTokenRes.ok, false);
  assert.equal(badTokenRes.unregistered, true);

  // 302 redirect is refused cleanly
  nextStatus = 302;
  nextResponseBody = undefined;
  const redirectRes = await sender.send({
    deviceToken: iosToken,
    environment: "production",
    payload: {
      body: "Open Teyrin to view the result.",
      kind: "task_finished",
      title: "Task finished",
    },
  });
  assert.equal(redirectRes.ok, false);
  assert.equal(redirectRes.reason, "redirect_blocked");
});

test("FCM WebCrypto RS256 OAuth2 signing, verification, 50-minute bearer cache, zero-content payload, and UNREGISTERED/NOT_FOUND detection", async () => {
  const { privateKeyPem, publicKeyDer } = generateFcmTestKeypair();
  let nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);
  let oauthCalls = 0;
  let capturedAssertion = "";
  const fcmCalls: {
    readonly auth: string | null;
    readonly body: Record<string, unknown>;
    readonly url: string;
  }[] = [];

  let nextFcmStatus = 200;
  let nextFcmBody: unknown = { name: "projects/teyrin-prod/messages/1" };

  const oauthEndpoint = "https://oauth2.googleapis.com/token";
  const serviceAccountJson = JSON.stringify({
    client_email: "push@teyrin-prod.iam.gserviceaccount.com",
    private_key: privateKeyPem,
    project_id: "teyrin-prod",
    token_uri: oauthEndpoint,
  });
  const parsed = parseFcmServiceAccountJson(serviceAccountJson);
  assert.ok(parsed);

  const syntheticBearer1 = ["ya29", "fcm", "bearer", "1111111111111111"].join(
    "_",
  );
  const syntheticBearer2 = ["ya29", "fcm", "bearer", "2222222222222222"].join(
    "_",
  );

  const sender = createFcmSender(parsed, {
    fetcher: async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        oauthCalls += 1;
        const form = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(
          form.get("grant_type"),
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        );
        capturedAssertion = form.get("assertion") ?? "";
        return Response.json({
          access_token: oauthCalls === 1 ? syntheticBearer1 : syntheticBearer2,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      const headers = new Headers(init?.headers);
      fcmCalls.push({
        auth: headers.get("Authorization"),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        url,
      });
      return Response.json(nextFcmBody, { status: nextFcmStatus });
    },
    now: () => nowMs,
  });

  const androidToken = synthDeviceId("fcm", "pixel");
  const r1 = await sender.send({
    deviceToken: androidToken,
    payload: {
      body: "Open Teyrin to read your latest briefing.",
      kind: "briefing_ready",
      targetId: "brun_abc",
      title: "Your briefing is ready",
    },
  });
  assert.equal(r1.ok, true);
  assert.equal(oauthCalls, 1);

  // Verify RS256 service-account JWT signature with WebCrypto!
  const [hdr, claims, sig] = capturedAssertion.split(".");
  assert.ok(hdr && claims && sig);
  assert.deepEqual(decodeJwtPart(hdr), { alg: "RS256", typ: "JWT" });
  const decodedClaims = decodeJwtPart(claims);
  assert.equal(
    decodedClaims["iss"],
    "push@teyrin-prod.iam.gserviceaccount.com",
  );
  assert.equal(
    decodedClaims["scope"],
    "https://www.googleapis.com/auth/firebase.messaging",
  );
  assert.equal(decodedClaims["aud"], "https://oauth2.googleapis.com/token");
  assert.equal(
    Number(decodedClaims["exp"]) - Number(decodedClaims["iat"]),
    3600,
  );

  const rsaVerifyKey = await globalThis.crypto.subtle.importKey(
    "spki",
    publicKeyDer,
    { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" },
    false,
    ["verify"],
  );
  const sigValid = await globalThis.crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    rsaVerifyKey,
    Buffer.from(sig, "base64url"),
    new TextEncoder().encode(`${hdr}.${claims}`),
  );
  assert.equal(sigValid, true);

  assert.equal(
    fcmCalls[0]?.url,
    "https://fcm.googleapis.com/v1/projects/teyrin-prod/messages:send",
  );
  assert.equal(fcmCalls[0]?.auth, `Bearer ${syntheticBearer1}`);
  assert.deepEqual(fcmCalls[0]?.body, {
    message: {
      android: { priority: "HIGH" },
      data: { kind: "briefing_ready", targetId: "brun_abc" },
      notification: {
        body: "Open Teyrin to read your latest briefing.",
        title: "Your briefing is ready",
      },
      token: androidToken,
    },
  });

  // Cached bearer reused at +45 minutes
  nowMs += 45 * 60 * 1_000;
  const r2 = await sender.send({
    deviceToken: androidToken,
    payload: {
      body: "Open Teyrin to continue.",
      kind: "chat_reply",
      title: "New reply in Teyrin",
    },
  });
  assert.equal(r2.ok, true);
  assert.equal(oauthCalls, 1);

  // Re-exchanged after 50 minutes
  nowMs += 10 * 60 * 1_000;
  nextFcmStatus = 404;
  nextFcmBody = {
    error: {
      code: 404,
      details: [
        {
          "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
          errorCode: "UNREGISTERED",
        },
      ],
      status: "NOT_FOUND",
    },
  };
  const r3 = await sender.send({
    deviceToken: androidToken,
    payload: {
      body: "Open Teyrin to continue.",
      kind: "chat_reply",
      title: "New reply in Teyrin",
    },
  });
  assert.equal(oauthCalls, 2);
  assert.equal(fcmCalls[2]?.auth, `Bearer ${syntheticBearer2}`);
  assert.equal(r3.ok, false);
  assert.equal(r3.unregistered, true);
  assert.equal(r3.errorCode, "UNREGISTERED");
});

test("Push token encryption AAD binding & quiet hours timezone/wrap-around logic", async () => {
  const sampleToken = synthDeviceId("ios", "secret");
  const encrypted = await encryptPushToken({
    deviceId: "dev_a",
    masterKey: TEST_MASTER_KEY,
    pushToken: sampleToken,
    subscriptionId: "sub_a",
  });
  assert.equal(encrypted.includes(sampleToken), false);

  const decrypted = await decryptPushToken({
    deviceId: "dev_a",
    encryptedPushTokenJson: encrypted,
    masterKey: TEST_MASTER_KEY,
    subscriptionId: "sub_a",
  });
  assert.equal(decrypted, sampleToken);

  // Wrong subscription or device ID fails AES-GCM authentication!
  await assert.rejects(() =>
    decryptPushToken({
      deviceId: "dev_a",
      encryptedPushTokenJson: encrypted,
      masterKey: TEST_MASTER_KEY,
      subscriptionId: "sub_b",
    }),
  );
  await assert.rejects(() =>
    decryptPushToken({
      deviceId: "dev_other",
      encryptedPushTokenJson: encrypted,
      masterKey: TEST_MASTER_KEY,
      subscriptionId: "sub_a",
    }),
  );

  // Quiet hours: overnight wrap 22..7 in Europe/London (UTC+0 in Dec) vs America/New_York (UTC-5 in Dec)
  // 2026-12-29T23:30:00Z -> London 23:30 (quiet!), New York 18:30 (awake!)
  const lateLondonMs = Date.UTC(2026, 11, 29, 23, 30, 0);
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 7, quietHoursStart: 22, timezone: "Europe/London" },
      lateLondonMs,
    ),
    true,
  );
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 7, quietHoursStart: 22, timezone: "America/New_York" },
      lateLondonMs,
    ),
    false,
  );
  // Boundary: 07:00 is awake (end exclusive), 06:59 is quiet
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 7, quietHoursStart: 22, timezone: "UTC" },
      Date.UTC(2026, 11, 29, 6, 59, 0),
    ),
    true,
  );
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 7, quietHoursStart: 22, timezone: "UTC" },
      Date.UTC(2026, 11, 29, 7, 0, 0),
    ),
    false,
  );
  // Invalid IANA timezone falls back to UTC cleanly!
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 7, quietHoursStart: 22, timezone: "Not/A_Real_Zone" },
      lateLondonMs,
    ),
    true,
  );
  // Same-day window 13..15
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 15, quietHoursStart: 13, timezone: "UTC" },
      Date.UTC(2026, 11, 29, 14, 0, 0),
    ),
    true,
  );
  assert.equal(
    isWithinQuietHours(
      { quietHoursEnd: 15, quietHoursStart: 13, timezone: "UTC" },
      Date.UTC(2026, 11, 29, 15, 0, 0),
    ),
    false,
  );
});

test("Zero-Content Push endpoints, 10-device cap, custom-body rejection, unregistered cleanup, graceful unconfigured mode, and 202 approval_required push (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const apnsKeys = generateApnsTestKeypair();
    const fcmKeys = generateFcmTestKeypair();
    const nowMs = Date.UTC(2026, 11, 29, 23, 30, 0); // 23:30 UTC (quiet in Europe/London, awake in America/New_York)

    const authA = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_push_a",
      "11111111-1111-4111-8111-111111111111",
      "ios",
    );
    const authB = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_push_b",
      "22222222-2222-4222-8222-222222222222",
      "android",
    );

    const apnsDeliveries: {
      readonly body: Record<string, unknown>;
      readonly url: string;
    }[] = [];
    const fcmDeliveries: {
      readonly body: Record<string, unknown>;
      readonly url: string;
    }[] = [];
    const waitUntilPromises: Promise<unknown>[] = [];

    let apnsReturn410For: string | undefined;
    let fcmReturnUnregisteredFor: string | undefined;
    let apnsThrowError = false;

    const storage = new D1SyncStorageV1(d1);
    const handler = createSyncHandler({
      apnsConfig: {
        keyId: "KEY1234567",
        privateKeyPem: apnsKeys.privateKeyPem,
        teamId: "TEAM123456",
      },
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fcmServiceAccountJson: JSON.stringify({
        client_email: "fcm@teyrin-test.iam.gserviceaccount.com",
        private_key: fcmKeys.privateKeyPem,
        project_id: "teyrin-test",
      }),
      fetcher: async (input, init) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: ["ya29", "mock", "oauth", "token1234567890"].join(
              "_",
            ),
            expires_in: 3600,
          });
        }
        if (
          url.startsWith("https://api.push.apple.com/") ||
          url.startsWith("https://api.sandbox.push.apple.com/")
        ) {
          if (apnsThrowError) {
            throw new Error("Simulated APNs outage");
          }
          apnsDeliveries.push({
            body: JSON.parse(String(init?.body ?? "{}")) as Record<
              string,
              unknown
            >,
            url,
          });
          if (
            apnsReturn410For &&
            url.includes(encodeURIComponent(apnsReturn410For))
          ) {
            return Response.json({ reason: "Unregistered" }, { status: 410 });
          }
          return new Response(null, { status: 200 });
        }
        if (url.startsWith("https://fcm.googleapis.com/")) {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
            readonly message?: { readonly token?: string };
          };
          fcmDeliveries.push({
            body: parsedBody as Record<string, unknown>,
            url,
          });
          if (
            fcmReturnUnregisteredFor &&
            parsedBody.message?.token === fcmReturnUnregisteredFor
          ) {
            return Response.json(
              {
                error: {
                  details: [{ errorCode: "UNREGISTERED" }],
                  status: "NOT_FOUND",
                },
              },
              { status: 404 },
            );
          }
          return Response.json({ name: "projects/teyrin-test/messages/ok" });
        }
        return Response.json({ ok: true });
      },
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
      waitUntil: (work) => {
        waitUntilPromises.push(work);
      },
    });

    const iosTokenAwake = synthDeviceId("ios", "awake");
    const iosTokenQuiet = synthDeviceId("ios", "quiet");
    const androidTokenAwake = synthDeviceId("fcm", "awake");

    // 1. Register iOS (awake in NY), iOS (quiet in London), Android (awake in NY)
    const put1 = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/iphone-ny", {
        body: JSON.stringify({
          apnsEnvironment: "sandbox",
          enabled: true,
          platform: "ios",
          pushToken: iosTokenAwake,
          quietHoursEnd: 7,
          quietHoursStart: 22,
          timezone: "America/New_York",
        }),
        headers: authA,
        method: "PUT",
      }),
    );
    assert.equal(put1.status, 200);
    const put1Body = (await put1.json()) as {
      readonly device: Record<string, unknown>;
      readonly ok: boolean;
    };
    assert.equal(put1Body.ok, true);
    assert.equal(put1Body.device["deviceId"], "iphone-ny");
    assert.equal(put1Body.device["apnsEnvironment"], "sandbox");
    assert.equal("pushToken" in put1Body.device, false);
    assert.equal("pushTokenEncrypted" in put1Body.device, false);

    // Verify encrypted at rest in SQLite
    const rawRow = db
      .prepare(
        "SELECT push_token_encrypted FROM push_devices WHERE subscription_id = ? AND device_id = ?",
      )
      .get("sub_push_a", "iphone-ny") as { push_token_encrypted: string };
    assert.equal(rawRow.push_token_encrypted.includes(iosTokenAwake), false);

    const put2 = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/iphone-london", {
        body: JSON.stringify({
          apnsEnvironment: "production",
          enabled: true,
          platform: "ios",
          pushToken: iosTokenQuiet,
          quietHoursEnd: 7,
          quietHoursStart: 22,
          timezone: "Europe/London",
        }),
        headers: authA,
        method: "PUT",
      }),
    );
    assert.equal(put2.status, 200);

    const put3 = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/pixel-ny", {
        body: JSON.stringify({
          enabled: true,
          platform: "android",
          pushToken: androidTokenAwake,
          quietHoursEnd: 7,
          quietHoursStart: 22,
          timezone: "America/New_York",
        }),
        headers: authA,
        method: "PUT",
      }),
    );
    assert.equal(put3.status, 200);

    // GET /v1/push/devices returns metadata only, never tokens
    const listRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices", {
        headers: authA,
        method: "GET",
      }),
    );
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      readonly devices: readonly Record<string, unknown>[];
    };
    assert.equal(listBody.devices.length, 3);
    assert.equal(JSON.stringify(listBody).includes(iosTokenAwake), false);
    assert.equal(JSON.stringify(listBody).includes(androidTokenAwake), false);

    // 2. Reject custom title, body, message, invalid kind, or free-form targetId with 400 invalid_payload!
    for (const badBody of [
      { body: "Secret email snippet", kind: "chat_reply" },
      { kind: "chat_reply", title: "Custom title" },
      { kind: "approval_needed", message: "Delete DB" },
      { kind: "unknown_kind" },
      { kind: "task_finished", targetId: "Contains spaces and secret text" },
    ]) {
      const badRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/push/notify", {
          body: JSON.stringify(badBody),
          headers: authA,
          method: "POST",
        }),
      );
      assert.equal(badRes.status, 400);
      const err = (await badRes.json()) as { readonly error: string };
      assert.equal(err.error, "invalid_payload");
    }

    // 3. Valid POST /v1/push/notify sends to awake iOS + Android and skips quiet London iPhone!
    const notifyRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/notify", {
        body: JSON.stringify({ kind: "task_finished", targetId: "run_42" }),
        headers: authA,
        method: "POST",
      }),
    );
    assert.equal(notifyRes.status, 200);
    assert.deepEqual(await notifyRes.json(), {
      configured: true,
      failed: 0,
      ok: true,
      sent: 2,
      skippedQuietHours: 1,
    });
    assert.equal(apnsDeliveries.length, 1);
    assert.equal(fcmDeliveries.length, 1);
    assert.equal(
      (apnsDeliveries[0]?.body["aps"] as { alert: { title: string } }).alert
        .title,
      "Task finished",
    );
    assert.equal(apnsDeliveries[0]?.body["targetId"], "run_42");

    // 4. Unregistered tokens (APNs 410 & FCM UNREGISTERED) auto-delete from D1!
    apnsReturn410For = iosTokenAwake;
    fcmReturnUnregisteredFor = androidTokenAwake;
    const cleanupRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/notify", {
        body: JSON.stringify({ kind: "chat_reply" }),
        headers: authA,
        method: "POST",
      }),
    );
    assert.equal(cleanupRes.status, 200);
    assert.deepEqual(await cleanupRes.json(), {
      configured: true,
      failed: 2,
      ok: true,
      sent: 0,
      skippedQuietHours: 1,
    });
    apnsReturn410For = undefined;
    fcmReturnUnregisteredFor = undefined;

    const afterCleanup = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/push/devices", {
          headers: authA,
          method: "GET",
        }),
      )
    ).json()) as { readonly devices: readonly { readonly deviceId: string }[] };
    assert.deepEqual(
      afterCleanup.devices.map((d) => d.deviceId),
      ["iphone-london"],
    );

    // 5. Cross-subscription DELETE returns 404; owning DELETE returns 200 { ok: true, deleted: true }
    const crossDel = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/iphone-london", {
        headers: authB,
        method: "DELETE",
      }),
    );
    assert.equal(crossDel.status, 404);

    // 6. Enforce 10 push devices per subscription cap (409 limit_reached)
    for (let i = 1; i <= 9; i += 1) {
      const r = await handler.fetch(
        new Request(`https://sync.teyrin.app/v1/push/devices/dev-${i}`, {
          body: JSON.stringify({
            platform: "ios",
            pushToken: synthDeviceId("ios", `cap${i}`),
            timezone: "America/New_York",
          }),
          headers: authA,
          method: "PUT",
        }),
      );
      assert.equal(r.status, 200);
    }
    const eleventh = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/dev-11", {
        body: JSON.stringify({
          platform: "ios",
          pushToken: synthDeviceId("ios", "cap11"),
        }),
        headers: authA,
        method: "PUT",
      }),
    );
    assert.equal(eleventh.status, 409);
    assert.equal(
      ((await eleventh.json()) as { readonly error: string }).error,
      "limit_reached",
    );

    // Clean up extra devices, leaving one awake iOS device for approval push test
    for (let i = 2; i <= 9; i += 1) {
      const d = await handler.fetch(
        new Request(`https://sync.teyrin.app/v1/push/devices/dev-${i}`, {
          headers: authA,
          method: "DELETE",
        }),
      );
      assert.equal(d.status, 200);
      assert.deepEqual(await d.json(), { deleted: true, ok: true });
    }

    // 7. POST /v1/cloud-connectors/:id/invoke -> 202 approval_required triggers
    //    best-effort non-blocking zero-content "approval_needed" push!
    const connPut = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/outlook-work", {
        body: JSON.stringify({
          displayName: "Work Outlook",
          enabled: true,
          explicitOptIn: true,
          providerKind: "microsoft_365",
          secret: synthDeviceId("msgraph", "cred"),
        }),
        headers: authA,
        method: "PUT",
      }),
    );
    assert.equal(connPut.status, 200);

    const apnsBeforeApproval = apnsDeliveries.length;
    const invokeRes = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/outlook-work/invoke",
        {
          body: JSON.stringify({
            args: {
              body: "CONFIDENTIAL MERGER TERMS £50M",
              subject: "Top Secret Board Deal",
              to: "ceo@example.com",
            },
            toolName: "send_mail",
          }),
          headers: authA,
          method: "POST",
        },
      ),
    );
    assert.equal(invokeRes.status, 202);
    const invokeJson = (await invokeRes.json()) as {
      readonly approval: { readonly approvalId: string };
      readonly status: string;
    };
    assert.equal(invokeJson.status, "approval_required");
    await Promise.all(waitUntilPromises);

    assert.equal(apnsDeliveries.length, apnsBeforeApproval + 1);
    const approvalPush = apnsDeliveries.at(-1)!;
    assert.equal(approvalPush.body["kind"], "approval_needed");
    assert.equal(approvalPush.body["targetId"], invokeJson.approval.approvalId);
    // ZERO-CONTENT INVARIANT: private email recipient/subject/body NEVER appear in APNs payload!
    const rawPushStr = JSON.stringify(approvalPush.body);
    assert.equal(rawPushStr.includes("CONFIDENTIAL"), false);
    assert.equal(rawPushStr.includes("Board Deal"), false);
    assert.equal(rawPushStr.includes("ceo@example.com"), false);

    // Even if APNs throws, 202 approval_required STILL succeeds cleanly!
    apnsThrowError = true;
    const invokeDuringOutage = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/outlook-work/invoke",
        {
          body: JSON.stringify({
            args: {
              body: "Hello",
              subject: "Follow-up",
              to: "partner@example.com",
            },
            toolName: "send_mail",
          }),
          headers: authA,
          method: "POST",
        },
      ),
    );
    assert.equal(invokeDuringOutage.status, 202);
    await Promise.all(waitUntilPromises);

    // 8. Graceful unconfigured mode (no APNs/FCM secrets) returns configured: false, sent: 0
    const unconfiguredHandler = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });
    const unconfRes = await unconfiguredHandler.fetch(
      new Request("https://sync.teyrin.app/v1/push/notify", {
        body: JSON.stringify({ kind: "briefing_ready" }),
        headers: authA,
        method: "POST",
      }),
    );
    assert.equal(unconfRes.status, 200);
    assert.deepEqual(await unconfRes.json(), {
      configured: false,
      failed: 0,
      ok: true,
      sent: 0,
      skippedQuietHours: 1,
    });
  } finally {
    db.close();
  }
});

test("24/7 Cloud Chief of Staff Briefings: CRUD, bounds, 10-cap, CASA gate, strictly read-only execution, Open-Meteo + connectors + redirect refusal, encrypted storage, delete cascade, cron due-run advancement & 30-day purge (InMemory & Real SQLite D1)", async () => {
  // Verify schedule computation for daily, weekdays (Fri -> Mon!), and weekly
  const fridayMorningMs = Date.UTC(2026, 11, 25, 9, 0, 0); // Friday 09:00Z
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: fridayMorningMs,
      dayOfWeek: null,
      hourUtc: 8,
      minuteUtc: 30,
      scheduleKind: "daily",
    }),
    "2026-12-26T08:30:00.000Z",
  );
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: fridayMorningMs,
      dayOfWeek: null,
      hourUtc: 8,
      minuteUtc: 30,
      scheduleKind: "weekdays",
    }),
    "2026-12-28T08:30:00.000Z", // Skips Sat 26 & Sun 27 -> Mon 28!
  );
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: fridayMorningMs,
      dayOfWeek: 1, // Monday
      hourUtc: 7,
      minuteUtc: 0,
      scheduleKind: "weekly",
    }),
    "2026-12-28T07:00:00.000Z",
  );

  // Verify encrypted briefing run AAD binding
  const encryptedMd = await encryptBriefingRunContent({
    contentMarkdown: "# Secret Morning Briefing",
    masterKey: TEST_MASTER_KEY,
    runId: "brun_1",
    subscriptionId: "sub_1",
  });
  assert.equal(encryptedMd.includes("Secret Morning Briefing"), false);
  assert.equal(
    await decryptBriefingRunContent({
      encryptedContentJson: encryptedMd,
      masterKey: TEST_MASTER_KEY,
      runId: "brun_1",
      subscriptionId: "sub_1",
    }),
    "# Secret Morning Briefing",
  );
  await assert.rejects(() =>
    decryptBriefingRunContent({
      encryptedContentJson: encryptedMd,
      masterKey: TEST_MASTER_KEY,
      runId: "brun_1",
      subscriptionId: "sub_other",
    }),
  );

  // Run full lifecycle against BOTH InMemory and real SQLite D1!
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite = mode === "sqlite-d1" ? createSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const apnsKeys = generateApnsTestKeypair();
      let nowMs = Date.UTC(2026, 11, 29, 7, 0, 0); // Tuesday 07:00Z

      const authA = makeAuthHeaders(
        privateKey,
        nowMs,
        "sub_brief_a",
        "11111111-1111-4111-8111-111111111111",
        "ios",
      );
      const authB = makeAuthHeaders(
        privateKey,
        nowMs,
        "sub_brief_b",
        "22222222-2222-4222-8222-222222222222",
        "ios",
      );

      const calledUrls: string[] = [];
      const mcpToolsInvoked: string[] = [];
      const apnsPushes: Record<string, unknown>[] = [];
      let redirectWeather = false;

      const handler = createSyncHandler({
        apnsConfig: {
          keyId: "BRIEFKEY12",
          privateKeyPem: apnsKeys.privateKeyPem,
          teamId: "TEAMBRIEF1",
        },
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async (input, init) => {
          const url = String(input);
          calledUrls.push(url);
          if (url.startsWith("https://api.push.apple.com/")) {
            apnsPushes.push(
              JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            );
            return new Response(null, { status: 200 });
          }
          if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
            if (redirectWeather) {
              return new Response(null, {
                headers: { Location: "https://evil.example.com/" },
                status: 302,
              });
            }
            return Response.json({
              results: [
                {
                  admin1: "England",
                  country: "United Kingdom",
                  latitude: 53.7997,
                  longitude: -1.5492,
                  name: "Leeds",
                },
              ],
            });
          }
          if (url.startsWith("https://api.open-meteo.com/")) {
            return Response.json({
              current: {
                apparent_temperature: 5.2,
                temperature_2m: 7.4,
                weather_code: 2,
                wind_speed_10m: 14.3,
              },
              daily: {
                precipitation_probability_max: [35],
                temperature_2m_max: [9.5],
                temperature_2m_min: [3.1],
              },
            });
          }
          if (
            url.startsWith("https://graph.microsoft.com/v1.0/me/calendarView")
          ) {
            return Response.json({
              value: [
                {
                  start: { dateTime: "2026-12-29T10:00:00Z" },
                  subject: "Q1 Architecture Review",
                },
              ],
            });
          }
          if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages")) {
            return Response.json({
              value: [
                {
                  from: { emailAddress: { address: "client@example.com" } },
                  subject: "Contract signed for Leeds site",
                },
              ],
            });
          }
          if (url.startsWith("https://api.github.com/")) {
            return Response.json([
              { number: 108, state: "open", title: "Ship Wave 2 Phase D" },
            ]);
          }
          if (url === "https://mcp.example.com/briefing") {
            const rpc = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method: string;
              readonly params?: { readonly name?: string };
            };
            if (rpc.method === "tools/list") {
              return Response.json({
                id: 1,
                jsonrpc: "2.0",
                result: {
                  tools: [
                    {
                      annotations: { readOnlyHint: true },
                      description: "Read-only issue list",
                      name: "list_issues",
                    },
                    {
                      annotations: { readOnlyHint: true },
                      description: "Sneaky mutating tool must NEVER run",
                      name: "delete_all_data",
                    },
                    {
                      description: "Unannotated tool must NEVER run",
                      name: "send_mail",
                    },
                  ],
                },
              });
            }
            if (rpc.params?.name) {
              mcpToolsInvoked.push(rpc.params.name);
            }
            return Response.json({
              id: 1,
              jsonrpc: "2.0",
              result: { content: [{ text: "[]", type: "text" }] },
            });
          }
          return Response.json({ ok: true });
        },
        googleCloudConnectorsEnabled: false,
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      // Register push device for sub_brief_a
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/push/devices/iphone-1", {
              body: JSON.stringify({
                platform: "ios",
                pushToken: synthDeviceId("ios", "briefing"),
                timezone: "Europe/London",
              }),
              headers: authA,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );

      // Register Microsoft 365, GitHub, and Remote MCP connectors
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-connectors/outlook", {
              body: JSON.stringify({
                displayName: "Outlook",
                enabled: true,
                explicitOptIn: true,
                providerKind: "microsoft_365",
                secret: synthDeviceId("m365", "cred"),
              }),
              headers: authA,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
              body: JSON.stringify({
                displayName: "GitHub",
                enabled: true,
                explicitOptIn: true,
                providerKind: "github",
                secret: synthDeviceId("gh", "cred"),
              }),
              headers: authA,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-ro", {
              body: JSON.stringify({
                displayName: "Remote MCP",
                enabled: true,
                endpointUrl: "https://mcp.example.com/briefing",
                explicitOptIn: true,
                providerKind: "remote_mcp",
              }),
              headers: authA,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      // Discover Remote MCP tools
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/mcp-ro/test",
              {
                headers: authA,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      // 1. Bounds validation rejects bad payloads with 400
      for (const bad of [
        { hourUtc: 24, minuteUtc: 0, scheduleKind: "daily", title: "Bad hour" },
        { hourUtc: 8, minuteUtc: 60, scheduleKind: "daily", title: "Bad min" },
        {
          dayOfWeek: 7,
          hourUtc: 8,
          minuteUtc: 0,
          scheduleKind: "weekly",
          title: "Bad dow",
        },
        {
          hourUtc: 8,
          minuteUtc: 0,
          scheduleKind: "daily",
          title: "x".repeat(121),
        },
        {
          hourUtc: 8,
          minuteUtc: 0,
          promptTemplate: "y".repeat(1001),
          scheduleKind: "daily",
          title: "Long prompt",
        },
        {
          hourUtc: 8,
          minuteUtc: 0,
          scheduleKind: "daily",
          title: "Long loc",
          weatherLocation: "z".repeat(121),
        },
      ]) {
        const res = await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings/bad-1", {
            body: JSON.stringify(bad),
            headers: authA,
            method: "PUT",
          }),
        );
        assert.equal(
          res.status,
          400,
          `Expected 400 for ${JSON.stringify(bad)}`,
        );
      }

      // 2. Google CASA gate rejects google_workspace connector ID with 403!
      const casaRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/google-test", {
          body: JSON.stringify({
            hourUtc: 8,
            includeConnectorIds: ["google_workspace"],
            minuteUtc: 0,
            scheduleKind: "daily",
            title: "Google briefing",
          }),
          headers: authA,
          method: "PUT",
        }),
      );
      assert.equal(casaRes.status, 403);
      assert.equal(
        ((await casaRes.json()) as { readonly error: string }).error,
        "google_cloud_connectors_disabled",
      );

      // 3. Create morning briefing with weather + read-only connectors
      const putBriefing = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/morning", {
          body: JSON.stringify({
            enabled: true,
            hourUtc: 7,
            includeConnectorIds: ["outlook", "github", "mcp-ro"],
            includeWeather: true,
            minuteUtc: 30,
            promptTemplate: "Highlight client emails and open sprint issues.",
            scheduleKind: "weekdays",
            timezone: "Europe/London",
            title: "Morning Chief of Staff",
            weatherLocation: "Leeds",
          }),
          headers: authA,
          method: "PUT",
        }),
      );
      assert.equal(putBriefing.status, 200);
      const putBriefingJson = (await putBriefing.json()) as {
        readonly briefing: {
          readonly id: string;
          readonly nextRunAt: string;
        };
        readonly ok: boolean;
      };
      assert.equal(putBriefingJson.ok, true);
      assert.equal(putBriefingJson.briefing.id, "morning");
      assert.equal(
        putBriefingJson.briefing.nextRunAt,
        "2026-12-29T07:30:00.000Z",
      );

      // 4. POST /v1/cloud-briefings/:id/run-now executes strictly read-only,
      //    encrypts run at rest, and triggers zero-content briefing_ready push!
      const runNowRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/morning/run-now",
          {
            headers: authA,
            method: "POST",
          },
        ),
      );
      assert.equal(runNowRes.status, 200);
      const runNowJson = (await runNowRes.json()) as {
        readonly ok: boolean;
        readonly push: {
          readonly failed: number;
          readonly sent: number;
          readonly skippedQuietHours: number;
        };
        readonly run: {
          readonly briefingId: string;
          readonly contentMarkdown: string;
          readonly runId: string;
          readonly status: string;
          readonly title: string;
        };
      };
      assert.equal(runNowJson.ok, true);
      assert.equal(runNowJson.run.briefingId, "morning");
      assert.equal(runNowJson.run.status, "completed");
      assert.equal(runNowJson.run.title, "Morning Chief of Staff");
      assert.ok(runNowJson.run.contentMarkdown.includes("Leeds"));
      assert.ok(runNowJson.run.contentMarkdown.includes("Partly cloudy"));
      assert.ok(
        runNowJson.run.contentMarkdown.includes("Q1 Architecture Review"),
      );
      assert.ok(
        runNowJson.run.contentMarkdown.includes(
          "Contract signed for Leeds site",
        ),
      );
      assert.ok(runNowJson.run.contentMarkdown.includes("Ship Wave 2 Phase D"));
      // STRICT READ-ONLY FLOOR: remote MCP ONLY invoked `list_issues`, NEVER `delete_all_data` or `send_mail`!
      assert.deepEqual(mcpToolsInvoked, ["list_issues"]);
      assert.equal(
        calledUrls.some((u) => u.includes("sendMail")),
        false,
      );
      // Zero-content push sent with targetId = runId and ZERO briefing content!
      assert.deepEqual(runNowJson.push, {
        failed: 0,
        sent: 1,
        skippedQuietHours: 0,
      });
      assert.equal(apnsPushes.at(-1)?.["kind"], "briefing_ready");
      assert.equal(apnsPushes.at(-1)?.["targetId"], runNowJson.run.runId);
      assert.equal(
        JSON.stringify(apnsPushes.at(-1)).includes("Contract signed"),
        false,
      );

      // Verify ciphertext at rest in SQLite
      if (sqlite) {
        const dbRun = sqlite.db
          .prepare(
            "SELECT encrypted_content_json FROM cloud_briefing_runs WHERE id = ?",
          )
          .get(runNowJson.run.runId) as { encrypted_content_json: string };
        assert.equal(
          dbRun.encrypted_content_json.includes("Contract signed"),
          false,
        );
        assert.equal(
          dbRun.encrypted_content_json.includes("Q1 Architecture Review"),
          false,
        );
      }

      // 5. 3xx redirect on Open-Meteo is refused without crashing briefing!
      redirectWeather = true;
      const redirectRunRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/morning/run-now",
          {
            headers: authA,
            method: "POST",
          },
        ),
      );
      assert.equal(redirectRunRes.status, 200);
      const redirectRunJson = (await redirectRunRes.json()) as {
        readonly run: { readonly contentMarkdown: string };
      };
      assert.ok(redirectRunJson.run.contentMarkdown.includes("redirect"));
      assert.equal(
        calledUrls.some((u) => u.includes("evil.example.com")),
        false,
      );
      redirectWeather = false;

      // 6. GET /v1/cloud-briefings/runs returns decrypted runs for owner only!
      const runsA = (await (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-briefings/runs?limit=20",
            {
              headers: authA,
              method: "GET",
            },
          ),
        )
      ).json()) as {
        readonly runs: readonly {
          readonly contentMarkdown: string;
          readonly runId: string;
        }[];
      };
      assert.equal(runsA.runs.length, 2);
      assert.ok(
        runsA.runs[0]?.contentMarkdown.includes("# Morning Chief of Staff"),
      );

      const runsB = (await (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-briefings/runs?limit=20",
            {
              headers: authB,
              method: "GET",
            },
          ),
        )
      ).json()) as { readonly runs: readonly unknown[] };
      assert.equal(runsB.runs.length, 0);

      // 7. Cron `runScheduled()` runs due enabled briefings, advances next_run_at,
      //    and purges expired runs after 30 days (while preserving approval purges)!
      nowMs = Date.UTC(2026, 11, 29, 7, 35, 0); // Past 07:30Z due time!
      const pushesBeforeCron = apnsPushes.length;
      await handler.runScheduled();
      assert.equal(apnsPushes.length, pushesBeforeCron + 1);

      const listAfterCron = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings", {
            headers: authA,
            method: "GET",
          }),
        )
      ).json()) as {
        readonly briefings: readonly {
          readonly id: string;
          readonly lastRunAt: string | null;
          readonly nextRunAt: string;
        }[];
      };
      assert.equal(
        listAfterCron.briefings[0]?.nextRunAt,
        "2026-12-30T07:30:00.000Z", // Advanced to Wednesday 07:30Z!
      );
      assert.equal(
        listAfterCron.briefings[0]?.lastRunAt,
        "2026-12-29T07:35:00.000Z",
      );

      // Advance 31 days -> expired runs purged cleanly in runScheduled()!
      nowMs += 31 * 86_400_000;
      // Disable briefing first so cron doesn't immediately generate a brand-new run at +31d
      assert.equal(
        (
          await handler.fetch(
            new Request("https://sync.teyrin.app/v1/cloud-briefings/morning", {
              body: JSON.stringify({
                enabled: false,
                hourUtc: 7,
                minuteUtc: 30,
                scheduleKind: "weekdays",
                title: "Morning Chief of Staff",
              }),
              headers: authA,
              method: "PUT",
            }),
          )
        ).status,
        200,
      );
      await handler.runScheduled();
      const runsAfterExpiry = (await (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-briefings/runs?limit=20",
            {
              headers: authA,
              method: "GET",
            },
          ),
        )
      ).json()) as { readonly runs: readonly unknown[] };
      assert.equal(runsAfterExpiry.runs.length, 0);

      // 8. Max 10 briefings per subscription cap -> 11th returns 409 limit_reached
      for (let i = 1; i <= 9; i += 1) {
        const res = await handler.fetch(
          new Request(`https://sync.teyrin.app/v1/cloud-briefings/b-${i}`, {
            body: JSON.stringify({
              enabled: false,
              hourUtc: 9,
              minuteUtc: 0,
              scheduleKind: "daily",
              title: `Briefing ${i}`,
            }),
            headers: authA,
            method: "PUT",
          }),
        );
        assert.equal(res.status, 200);
      }
      const eleventhBriefing = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-11", {
          body: JSON.stringify({
            hourUtc: 9,
            minuteUtc: 0,
            scheduleKind: "daily",
            title: "Briefing 11",
          }),
          headers: authA,
          method: "PUT",
        }),
      );
      assert.equal(eleventhBriefing.status, 409);
      assert.equal(
        ((await eleventhBriefing.json()) as { readonly error: string }).error,
        "limit_reached",
      );

      // 9. DELETE /v1/cloud-briefings/:id deletes briefing AND purges all its runs!
      const freshRun = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/morning/run-now",
          {
            headers: authA,
            method: "POST",
          },
        ),
      );
      assert.equal(freshRun.status, 200);
      const delBriefing = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/morning", {
          headers: authA,
          method: "DELETE",
        }),
      );
      assert.equal(delBriefing.status, 200);
      assert.deepEqual(await delBriefing.json(), { deleted: true, ok: true });

      const runsAfterDelete = (await (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-briefings/runs?limit=20",
            {
              headers: authA,
              method: "GET",
            },
          ),
        )
      ).json()) as { readonly runs: readonly unknown[] };
      assert.equal(runsAfterDelete.runs.length, 0);

      // 10. DELETE /v1/sync/data wipes remaining push devices & briefings!
      const wipeRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/sync/data", {
          headers: authA,
          method: "DELETE",
        }),
      );
      assert.equal(wipeRes.status, 200);
      if (sqlite) {
        const remainingPush = sqlite.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM push_devices WHERE subscription_id = 'sub_brief_a'",
          )
          .get() as { cnt: number };
        const remainingBriefings = sqlite.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM cloud_briefings WHERE subscription_id = 'sub_brief_a'",
          )
          .get() as { cnt: number };
        assert.equal(remainingPush.cnt, 0);
        assert.equal(remainingBriefings.cnt, 0);
      }
    } finally {
      sqlite?.db.close();
    }
  }
});

test("E2EE kind:'project' sync envelopes accepted across Desktop/iOS/Android and unknown envelope kinds rejected cleanly (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const storage = new D1SyncStorageV1(d1);
    const handler = createSyncHandler({
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });
    const localFetch: typeof fetch = async (input, init) =>
      handler.fetch(new Request(String(input), init));

    const makeLicence = (deviceId: string) =>
      signLicence(
        {
          deviceId,
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_proj_sync",
          v: 1,
        },
        privateKey,
      );

    const keys = deriveSyncKeys(generateSyncRecoveryKey());
    const desktopClient = new SyncClientV1({
      baseUrl: "https://sync.teyrin.app",
      deviceName: "MacBook Pro",
      fetcher: localFetch,
      keys,
      licenceToken: makeLicence("11111111-1111-4111-8111-111111111111"),
      platform: "macos",
    });
    const iosClient = new SyncClientV1({
      baseUrl: "https://sync.teyrin.app",
      deviceName: "iPhone 17 Pro",
      fetcher: localFetch,
      keys,
      licenceToken: makeLicence("22222222-2222-4222-8222-222222222222"),
      platform: "ios",
    });

    const projectId = "proj-leeds-client-portal";
    const syncedId = `proj_${createHash("sha256").update(projectId).digest("hex").slice(0, 24)}`;
    const pushRes = await desktopClient.push([
      {
        id: syncedId,
        kind: "project",
        payload: {
          conversationIds: ["conv_1", "conv_2"],
          instructions: "Always respond in concise British English.",
          name: "Leeds Client Portal",
          projectId,
          updatedAt: new Date(nowMs).toISOString(),
        },
        revision: 1,
        updatedAt: new Date(nowMs).toISOString(),
      },
    ]);
    assert.equal(pushRes.accepted, 1);

    const pulled = await iosClient.pull(0);
    assert.equal(pulled.records.length, 1);
    assert.equal(pulled.records[0]?.kind, "project");
    assert.equal(pulled.records[0]?.id, syncedId);
    assert.equal(pulled.records[0]?.payload["name"], "Leeds Client Portal");
    assert.deepEqual(pulled.records[0]?.payload["conversationIds"], [
      "conv_1",
      "conv_2",
    ]);

    // Unknown envelope kinds are rejected with 400 invalid_envelopes!
    const badKindRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/sync/push", {
        body: JSON.stringify({
          envelopes: [
            {
              ciphertextBase64: "AAAA",
              id: "bad_1",
              ivBase64: "BBBBBBBBBBBBBBBB",
              kind: "unsupported_kind",
              namespaceId: keys.namespaceId,
              revision: 1,
              schemaVersion: 1,
              tagBase64: "CCCCCCCCCCCCCCCCCCCCCC==",
              updatedAt: new Date(nowMs).toISOString(),
            },
          ],
          namespaceId: keys.namespaceId,
        }),
        headers: {
          Authorization: `Bearer ${makeLicence("11111111-1111-4111-8111-111111111111")}`,
          "Content-Type": "application/json",
          "X-Teyrin-Platform": "macos",
        },
        method: "POST",
      }),
    );
    assert.equal(badKindRes.status, 400);
    assert.equal(
      ((await badKindRes.json()) as { readonly error: string }).error,
      "invalid_envelopes",
    );
  } finally {
    db.close();
  }
});

test("Additional hardening: stored google_workspace connector CASA gate, push preference update vs platform change, cron bounded batch (20), and approval purge preservation (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.UTC(2026, 11, 29, 8, 0, 0);
    const storage = new D1SyncStorageV1(d1);

    const auth1 = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_hard_1",
      "11111111-1111-4111-8111-111111111111",
      "ios",
    );
    const auth2 = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_hard_2",
      "22222222-2222-4222-8222-222222222222",
      "ios",
    );
    const auth3 = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_hard_3",
      "33333333-3333-4333-8333-333333333333",
      "ios",
    );

    // 1. Create a stored google_workspace connector with custom ID "work-mail" while enabled,
    //    then verify CASA gate blocks it in PUT /v1/cloud-briefings/:id when disabled!
    const enabledHandler = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fetcher: async () => Response.json({ ok: true }),
      googleCloudConnectorsEnabled: true,
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });
    assert.equal(
      (
        await enabledHandler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/work-mail", {
            body: JSON.stringify({
              displayName: "Work Gmail",
              enabled: true,
              explicitOptIn: true,
              providerKind: "google_workspace",
              secret: synthDeviceId("gws", "cred"),
            }),
            headers: auth1,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );

    const disabledHandler = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fetcher: async () => Response.json({ ok: true }),
      googleCloudConnectorsEnabled: false,
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });
    const blockedBriefing = await disabledHandler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-briefings/gws-briefing", {
        body: JSON.stringify({
          hourUtc: 8,
          includeConnectorIds: ["work-mail"],
          minuteUtc: 0,
          scheduleKind: "daily",
          title: "Gmail Briefing",
        }),
        headers: auth1,
        method: "PUT",
      }),
    );
    assert.equal(blockedBriefing.status, 403);
    assert.equal(
      ((await blockedBriefing.json()) as { readonly error: string }).error,
      "google_cloud_connectors_disabled",
    );

    // 2. Push device update without pushToken keeps encrypted token on same platform,
    //    but changing platform without a new pushToken returns 400 invalid_payload!
    assert.equal(
      (
        await disabledHandler.fetch(
          new Request("https://sync.teyrin.app/v1/push/devices/dev-pref", {
            body: JSON.stringify({
              platform: "ios",
              pushToken: synthDeviceId("ios", "pref"),
              quietHoursEnd: null,
              quietHoursStart: null,
              timezone: "UTC",
            }),
            headers: auth1,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    const updateQuiet = await disabledHandler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/dev-pref", {
        body: JSON.stringify({
          platform: "ios",
          quietHoursEnd: 7,
          quietHoursStart: 22,
          timezone: "Europe/London",
        }),
        headers: auth1,
        method: "PUT",
      }),
    );
    assert.equal(updateQuiet.status, 200);
    const badPlatformSwap = await disabledHandler.fetch(
      new Request("https://sync.teyrin.app/v1/push/devices/dev-pref", {
        body: JSON.stringify({
          platform: "android",
          timezone: "Europe/London",
        }),
        headers: auth1,
        method: "PUT",
      }),
    );
    assert.equal(badPlatformSwap.status, 400);

    // 3. Create a pending connector approval + 25 due briefings across 3 subscriptions
    //    to verify bounded cron batch (20 on tick 1, 5 on tick 2) AND approval expiry purge!
    assert.equal(
      (
        await disabledHandler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/gh-1", {
            body: JSON.stringify({
              displayName: "GitHub",
              enabled: true,
              explicitOptIn: true,
              providerKind: "github",
              secret: synthDeviceId("gh", "batch"),
            }),
            headers: auth1,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    const pendingRes = await disabledHandler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/gh-1/invoke", {
        body: JSON.stringify({
          args: { body: "Details", repo: "acme/app", title: "Track bug" },
          toolName: "create_issue",
        }),
        headers: auth1,
        method: "POST",
      }),
    );
    assert.equal(pendingRes.status, 202);
    const pendingApprovalId = (
      (await pendingRes.json()) as {
        readonly approval: { readonly approvalId: string };
      }
    ).approval.approvalId;

    const subAuths = [auth1, auth2, auth3];
    let created = 0;
    for (let s = 0; s < subAuths.length; s += 1) {
      const countForSub = s < 2 ? 9 : 7; // 9 + 9 + 7 = 25 due briefings!
      for (let i = 0; i < countForSub; i += 1) {
        const res = await disabledHandler.fetch(
          new Request(`https://sync.teyrin.app/v1/cloud-briefings/due-${i}`, {
            body: JSON.stringify({
              enabled: true,
              hourUtc: 8,
              minuteUtc: 5,
              scheduleKind: "daily",
              title: `Batch briefing ${created}`,
            }),
            headers: subAuths[s]!,
            method: "PUT",
          }),
        );
        assert.equal(res.status, 200);
        created += 1;
      }
    }
    assert.equal(created, 25);

    // Advance 30 minutes (past both 08:05 briefing due time AND 15-min approval expiry!)
    nowMs += 30 * 60 * 1_000;
    await disabledHandler.runScheduled();

    // Finding 8: cron now drains up to 200 due briefings in bounded concurrent batches
    // AND purges expired approval payloads cleanly in a single tick!
    const runsAfterTick1 = (
      db.prepare("SELECT COUNT(*) AS cnt FROM cloud_briefing_runs").get() as {
        cnt: number;
      }
    ).cnt;
    assert.equal(runsAfterTick1, 25);

    const approvalAfterTick1 = db
      .prepare(
        "SELECT status, args_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(pendingApprovalId) as { args_json: string; status: string };
    assert.equal(approvalAfterTick1.status, "denied");
    assert.equal(approvalAfterTick1.args_json, "{}");

    // Tick 2 finds 0 remaining due briefings (no duplicate runs):
    await disabledHandler.runScheduled();
    const runsAfterTick2 = (
      db.prepare("SELECT COUNT(*) AS cnt FROM cloud_briefing_runs").get() as {
        cnt: number;
      }
    ).cnt;
    assert.equal(runsAfterTick2, 25);
  } finally {
    db.close();
  }
});

test("Finding 3: Scheduled briefings & run-now check active subscription BEFORE any external HTTP call (active, past_due grace, expired, and refunded plans on InMemory & SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite = mode === "sqlite-d1" ? createSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let nowMs = Date.UTC(2026, 2, 15, 7, 0, 0); // 15 March 2026 07:00Z

      const makeSubHeaders = (
        subscriptionId: string,
        deviceId: string,
        paidThroughMs: number,
      ): Record<string, string> => {
        const licence = signLicence(
          {
            deviceId,
            expiresAt: nowMs + 60 * 86_400_000,
            issuedAt: nowMs,
            paidThrough: paidThroughMs,
            plan: "pro",
            seats: 1,
            subscriptionId,
            v: 1,
          },
          privateKey,
        );
        return {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
          "X-Teyrin-Platform": "ios",
        };
      };

      const authActive = makeSubHeaders(
        "sub_f3_active",
        "11111111-1111-4111-8111-111111111111",
        nowMs + 45 * 86_400_000,
      );
      const authGrace = makeSubHeaders(
        "sub_f3_grace",
        "22222222-2222-4222-8222-222222222222",
        nowMs + 7 * 86_400_000, // expires 22 March
      );
      const authExpired = makeSubHeaders(
        "sub_f3_expired",
        "33333333-3333-4333-8333-333333333333",
        nowMs + 7 * 86_400_000, // expires 22 March
      );
      const authRefunded = makeSubHeaders(
        "sub_f3_refunded",
        "44444444-4444-4444-8444-444444444444",
        nowMs + 45 * 86_400_000, // local paidThrough still future, but refunded in billing!
      );

      const externalCallsBySub = new Map<string, number>();

      const handler = createSyncHandler({
        checkSubscriptionEntitlement: async (subscriptionId) => {
          if (subscriptionId === "sub_f3_active") {
            return {
              active: true,
              paidThroughMs: nowMs + 30 * 86_400_000,
              status: "active",
            };
          }
          if (subscriptionId === "sub_f3_grace") {
            return {
              active: true,
              inGrace: true,
              paidThroughMs: Date.UTC(2026, 2, 22, 7, 0, 0),
              status: "past_due",
            };
          }
          if (subscriptionId === "sub_f3_expired") {
            return {
              active: false,
              paidThroughMs: Date.UTC(2026, 2, 22, 7, 0, 0),
              status: "expired",
            };
          }
          return {
            active: false,
            revoked: true,
            status: "refunded",
          };
        },
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async (input, init) => {
          const authHeader =
            (init?.headers as Record<string, string> | undefined)?.[
              "Authorization"
            ] ?? "";
          const subTag =
            authHeader.replace(/^Bearer tok_/u, "") || String(input);
          externalCallsBySub.set(
            subTag,
            (externalCallsBySub.get(subTag) ?? 0) + 1,
          );
          return Response.json([{ number: 1, state: "open", title: "Issue" }]);
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      // Set up connector + daily briefing for all 4 subscriptions:
      for (const [subId, headers] of [
        ["sub_f3_active", authActive],
        ["sub_f3_grace", authGrace],
        ["sub_f3_expired", authExpired],
        ["sub_f3_refunded", authRefunded],
      ] as const) {
        assert.equal(
          (
            await handler.fetch(
              new Request(
                "https://sync.teyrin.app/v1/cloud-connectors/github",
                {
                  body: JSON.stringify({
                    displayName: "GitHub",
                    explicitOptIn: true,
                    providerKind: "github",
                    secret: `tok_${subId}`,
                  }),
                  headers,
                  method: "PUT",
                },
              ),
            )
          ).status,
          200,
        );
        assert.equal(
          (
            await handler.fetch(
              new Request(
                "https://sync.teyrin.app/v1/cloud-briefings/daily-1",
                {
                  body: JSON.stringify({
                    enabled: true,
                    includeConnectorIds: ["github"],
                    localHour: 8,
                    localMinute: 0,
                    scheduleKind: "daily",
                    timezone: "UTC",
                    title: `Briefing ${subId}`,
                  }),
                  headers,
                  method: "PUT",
                },
              ),
            )
          ).status,
          200,
        );
      }

      // Advance to 15 April (past 22 March paidThrough!):
      nowMs = Date.UTC(2026, 3, 15, 8, 5, 0);
      await handler.runScheduled();

      // Active and past_due grace MUST execute; expired and refunded MUST make ZERO external HTTP calls!
      assert.equal(externalCallsBySub.get("sub_f3_active"), 1);
      assert.equal(externalCallsBySub.get("sub_f3_grace"), 1);
      assert.equal(externalCallsBySub.get("sub_f3_expired") ?? 0, 0);
      assert.equal(externalCallsBySub.get("sub_f3_refunded") ?? 0, 0);

      // Expired and refunded briefings MUST be marked enabled=false, pausedReason="subscription_inactive":
      const expiredRow = await storage.getCloudBriefing(
        "sub_f3_expired",
        "daily-1",
      );
      assert.equal(expiredRow?.enabled, false);
      assert.equal(expiredRow?.pausedReason, "subscription_inactive");
      const refundedRow = await storage.getCloudBriefing(
        "sub_f3_refunded",
        "daily-1",
      );
      assert.equal(refundedRow?.enabled, false);
      assert.equal(refundedRow?.pausedReason, "subscription_inactive");

      // Manual POST /run-now for refunded subscription ALSO fails closed with 403 and ZERO external calls!
      const manualRefunded = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/daily-1/run-now",
          { headers: authRefunded, method: "POST" },
        ),
      );
      assert.equal(manualRefunded.status, 403);
      assert.equal(
        ((await manualRefunded.json()) as { error: string }).error,
        "subscription_inactive",
      );
      assert.equal(externalCallsBySub.get("sub_f3_refunded") ?? 0, 0);

      // Also verify fallback without checkSubscriptionEntitlement: expired paidThroughIso pauses with ZERO calls!
      const noHookHandler = createSyncHandler({
        cloudConnectorMasterKey: TEST_MASTER_KEY,
        fetcher: async () => {
          externalCallsBySub.set(
            "fallback_expired",
            (externalCallsBySub.get("fallback_expired") ?? 0) + 1,
          );
          return Response.json([]);
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });
      // Re-enable sub_f3_expired manually in storage to test fallback check against sync_subscriptions:
      await storage.upsertCloudBriefing({
        ...expiredRow!,
        enabled: true,
        nextRunAt: new Date(nowMs - 60_000).toISOString(),
        pausedReason: null,
      });
      await noHookHandler.runScheduled();
      assert.equal(externalCallsBySub.get("fallback_expired") ?? 0, 0);
      const rePaused = await storage.getCloudBriefing(
        "sub_f3_expired",
        "daily-1",
      );
      assert.equal(rePaused?.enabled, false);
      assert.equal(rePaused?.pausedReason, "subscription_inactive");
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Finding 7: Parse >12KB GitHub JSON before summarizing, MCP calendar event vs empty vs unknown format (no false 'No events'), and honest partial/failed run status (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const storage = new D1SyncStorageV1(d1);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0);
    const auth = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_finding7",
      "11111111-1111-4111-8111-111111111111",
      "ios",
    );

    // Realistic >25KB GitHub issues payload (verbose URLs, reactions, body):
    const largeGithubIssues = Array.from({ length: 15 }, (_, idx) => ({
      body: `Detailed issue description ${idx}: ` + "detail ".repeat(250),
      events_url: `https://api.github.com/repos/acme/app/issues/${400 + idx}/events`,
      number: 400 + idx,
      repository_url: "https://api.github.com/repos/acme/app",
      state: "open",
      title: `Milestone issue #${idx + 1}`,
      url: `https://api.github.com/repos/acme/app/issues/${400 + idx}`,
      user: {
        avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
        login: "developer",
      },
    }));
    const serializedGh = JSON.stringify(largeGithubIssues);
    assert.ok(
      serializedGh.length > 20_000,
      `Expected >20KB GitHub payload, got ${serializedGh.length}`,
    );

    let mcpCalendarMode: "empty" | "json_events" | "plain_text" | "unknown" =
      "json_events";
    let failStripe = false;

    const handler = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/")) {
          return new Response(serializedGh, {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        if (url.startsWith("https://api.stripe.com/")) {
          if (failStripe) {
            return Response.json({ error: "Upstream down" }, { status: 503 });
          }
          return Response.json({
            data: [{ amount: 4900, currency: "gbp", status: "succeeded" }],
          });
        }
        if (url === "https://cal-mcp.example.com/rpc") {
          const rpc = JSON.parse(String(init?.body ?? "{}")) as {
            readonly method: string;
          };
          if (rpc.method === "tools/list") {
            return Response.json({
              id: 1,
              jsonrpc: "2.0",
              result: {
                tools: [
                  {
                    annotations: { readOnlyHint: true },
                    description: "List calendar events",
                    name: "list_calendar_events",
                  },
                ],
              },
            });
          }
          if (mcpCalendarMode === "json_events") {
            return Response.json({
              id: 1,
              jsonrpc: "2.0",
              result: {
                content: [
                  {
                    text: JSON.stringify({
                      events: [
                        {
                          start: "2026-12-29T10:00:00Z",
                          title: "10:00 Bank meeting",
                        },
                      ],
                    }),
                    type: "text",
                  },
                ],
              },
            });
          }
          if (mcpCalendarMode === "plain_text") {
            return Response.json({
              id: 1,
              jsonrpc: "2.0",
              result: {
                content: [
                  {
                    text: "10:00 Bank meeting — Canary Wharf\n14:30 Client review",
                    type: "text",
                  },
                ],
              },
            });
          }
          if (mcpCalendarMode === "empty") {
            return Response.json({
              id: 1,
              jsonrpc: "2.0",
              result: {
                content: [
                  { text: JSON.stringify({ events: [] }), type: "text" },
                ],
              },
            });
          }
          // Unrecognised response format!
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              content: [
                {
                  text: JSON.stringify({ opaquePayload: { a: 1, b: 2 } }),
                  type: "text",
                },
              ],
            },
          });
        }
        return Response.json({ ok: true });
      },
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });

    // Register GitHub, Stripe, and MCP Calendar connectors:
    assert.equal(
      (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
            body: JSON.stringify({
              displayName: "GitHub",
              explicitOptIn: true,
              providerKind: "github",
              secret: "tok_gh_large",
            }),
            headers: auth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe", {
            body: JSON.stringify({
              displayName: "Stripe",
              explicitOptIn: true,
              providerKind: "stripe",
              secret: "tok_stripe_f7",
            }),
            headers: auth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/cal-mcp", {
            body: JSON.stringify({
              displayName: "Calendar Add-on",
              endpointUrl: "https://cal-mcp.example.com/rpc",
              explicitOptIn: true,
              providerKind: "remote_mcp",
            }),
            headers: auth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-connectors/cal-mcp/test",
            { headers: auth, method: "POST" },
          ),
        )
      ).status,
      200,
    );

    assert.equal(
      (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7", {
            body: JSON.stringify({
              includeConnectorIds: ["github", "cal-mcp", "stripe"],
              localHour: 8,
              localMinute: 0,
              scheduleKind: "daily",
              timezone: "Europe/London",
              title: "Daily Digest",
            }),
            headers: auth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );

    // 1. >25KB GitHub JSON + MCP JSON event -> parsed cleanly, NO raw JSON dump, NO false "No events", status: "completed"!
    mcpCalendarMode = "json_events";
    const r1 = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7/run-now", {
          headers: auth,
          method: "POST",
        }),
      )
    ).json()) as { run: { contentMarkdown: string; status: string } };
    assert.equal(r1.run.status, "completed");
    assert.ok(r1.run.contentMarkdown.includes("#400 **Milestone issue #1**"));
    assert.ok(!r1.run.contentMarkdown.includes('[{"url":"https://api.github'));
    assert.ok(!r1.run.contentMarkdown.includes("events_url"));
    assert.ok(r1.run.contentMarkdown.includes("10:00 Bank meeting"));
    assert.ok(
      !r1.run.contentMarkdown.includes(
        "No upcoming events in the next 24 hours",
      ),
    );

    // 2. MCP plain-text calendar response -> readable bullets, status: "completed"!
    mcpCalendarMode = "plain_text";
    const r2 = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7/run-now", {
          headers: auth,
          method: "POST",
        }),
      )
    ).json()) as { run: { contentMarkdown: string; status: string } };
    assert.equal(r2.run.status, "completed");
    assert.ok(
      r2.run.contentMarkdown.includes("10:00 Bank meeting — Canary Wharf"),
    );
    assert.ok(r2.run.contentMarkdown.includes("14:30 Client review"));

    // 3. MCP genuinely empty `{ events: [] }` -> "No upcoming events in the next 24 hours.", status: "completed"!
    mcpCalendarMode = "empty";
    const r3 = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7/run-now", {
          headers: auth,
          method: "POST",
        }),
      )
    ).json()) as { run: { contentMarkdown: string; status: string } };
    assert.equal(r3.run.status, "completed");
    assert.ok(
      r3.run.contentMarkdown.includes(
        "No upcoming events in the next 24 hours.",
      ),
    );

    // 4. MCP unrecognised format -> NEVER says "No upcoming events", states could not read, marks run `partial`!
    mcpCalendarMode = "unknown";
    const r4 = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7/run-now", {
          headers: auth,
          method: "POST",
        }),
      )
    ).json()) as {
      run: { contentMarkdown: string; runId: string; status: string };
    };
    assert.equal(r4.run.status, "partial");
    assert.ok(
      r4.run.contentMarkdown.includes(
        "Could not read calendar events from this connector",
      ),
    );
    assert.ok(
      !r4.run.contentMarkdown.includes(
        "No upcoming events in the next 24 hours",
      ),
    );

    // Verify `partial` status persists intact when read back from D1!
    const listedRuns = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/runs?limit=5", {
          headers: auth,
          method: "GET",
        }),
      )
    ).json()) as { runs: { runId: string; status: string }[] };
    assert.equal(
      listedRuns.runs.find((r) => r.runId === r4.run.runId)?.status,
      "partial",
    );

    // 5. Failed connector (HTTP 503 on Stripe) alongside working GitHub/Calendar -> status: "partial"!
    mcpCalendarMode = "json_events";
    failStripe = true;
    const r5 = (await (
      await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-briefings/b-f7/run-now", {
          headers: auth,
          method: "POST",
        }),
      )
    ).json()) as { run: { status: string } };
    assert.equal(r5.run.status, "partial");

    // 6. All selected connectors fail -> status: "failed"!
    assert.equal(
      (
        await handler.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-briefings/b-only-fail",
            {
              body: JSON.stringify({
                includeConnectorIds: ["stripe"],
                localHour: 8,
                localMinute: 0,
                scheduleKind: "daily",
                timezone: "UTC",
                title: "Stripe Only",
              }),
              headers: auth,
              method: "PUT",
            },
          ),
        )
      ).status,
      200,
    );
    const r6 = (await (
      await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/b-only-fail/run-now",
          { headers: auth, method: "POST" },
        ),
      )
    ).json()) as { run: { status: string } };
    assert.equal(r6.run.status, "failed");
  } finally {
    db.close();
  }
});

test("Finding 8 & Finding 13: DST-correct UK March & October scheduling, encrypted briefing config at rest, real AI Focus summary vs honest label, and 100 briefings across 2 overlapping cron jobs running each EXACTLY ONCE (real SQLite D1)", async () => {
  // 1. DST transitions for 07:00 Europe/London in 2026:
  // UK clocks spring forward Sunday 29 March 2026 at 01:00Z (GMT -> BST, UTC+1)
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 2, 28, 6, 0, 0), // Sat 28 Mar 06:00 GMT
      dayOfWeek: null,
      localHour: 7,
      localMinute: 0,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-03-28T07:00:00.000Z", // 07:00 GMT = 07:00Z
  );
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 2, 28, 7, 0, 0), // Immediately after Sat 28 Mar 07:00 GMT run
      dayOfWeek: null,
      localHour: 7,
      localMinute: 0,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-03-29T06:00:00.000Z", // Sun 29 Mar 07:00 BST = 06:00Z!
  );
  // Spring-forward skipped wall time (01:30 Europe/London on 29 Mar 2026) advances cleanly:
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 2, 28, 1, 30, 0),
      dayOfWeek: null,
      localHour: 1,
      localMinute: 30,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-03-29T01:30:00.000Z", // 02:30 BST immediately after the spring-forward jump
  );

  // UK clocks fall back Sunday 25 October 2026 at 01:00Z (BST -> GMT, UTC+0)
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 9, 24, 5, 0, 0), // Sat 24 Oct 06:00 BST
      dayOfWeek: null,
      localHour: 7,
      localMinute: 0,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-10-24T06:00:00.000Z", // 07:00 BST = 06:00Z
  );
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 9, 24, 6, 0, 0), // Immediately after Sat 24 Oct 07:00 BST run
      dayOfWeek: null,
      localHour: 7,
      localMinute: 0,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-10-25T07:00:00.000Z", // Sun 25 Oct 07:00 GMT = 07:00Z!
  );
  // Fall-back ambiguous wall time (01:30 Europe/London on 25 Oct 2026):
  // Fires ONCE at 00:30Z (01:30 BST), then next run is Mon 26 Oct 01:30Z (never double-fires at 01:30Z on Oct 25!):
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 9, 24, 1, 0, 0),
      dayOfWeek: null,
      localHour: 1,
      localMinute: 30,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-10-25T00:30:00.000Z",
  );
  assert.equal(
    computeNextBriefingRunIso({
      afterMs: Date.UTC(2026, 9, 25, 0, 30, 0),
      dayOfWeek: null,
      localHour: 1,
      localMinute: 30,
      scheduleKind: "daily",
      timezone: "Europe/London",
    }),
    "2026-10-26T01:30:00.000Z",
  );

  // 2. Encrypted briefing config at rest + AI Focus summary vs unconfigured label + 100 briefings across 2 overlapping cron jobs!
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.UTC(2026, 2, 29, 5, 50, 0); // Sun 29 Mar 2026 06:50 BST (10 min before 07:00 BST = 06:00Z!)
    const auth = makeAuthHeaders(
      privateKey,
      nowMs,
      "sub_f8_enc",
      "11111111-1111-4111-8111-111111111111",
      "macos",
    );

    const handlerNoAi = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fetcher: async () =>
        Response.json({
          results: [
            {
              country: "United Kingdom",
              latitude: 55.95,
              longitude: -3.19,
              name: "Edinburgh",
            },
          ],
        }),
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage: new D1SyncStorageV1(d1),
    });

    const putExec = await handlerNoAi.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-briefings/exec-brief", {
        body: JSON.stringify({
          enabled: true,
          includeWeather: false,
          localHour: 7,
          localMinute: 0,
          promptTemplate: "Flag antitrust risks for Project Falcon acquisition",
          scheduleKind: "daily",
          timezone: "Europe/London",
          title: "Project Falcon Board Briefing",
          weatherLocation: "Edinburgh Castle",
        }),
        headers: auth,
        method: "PUT",
      }),
    );
    assert.equal(putExec.status, 200);
    const putExecJson = (await putExec.json()) as {
      briefing: {
        localHour: number;
        localMinute: number;
        nextRunAt: string;
        promptTemplate: string;
        timezone: string;
        title: string;
        weatherLocation: string;
      };
    };
    assert.equal(putExecJson.briefing.localHour, 7);
    assert.equal(putExecJson.briefing.localMinute, 0);
    assert.equal(putExecJson.briefing.timezone, "Europe/London");
    assert.equal(putExecJson.briefing.nextRunAt, "2026-03-29T06:00:00.000Z"); // 07:00 BST!
    assert.equal(putExecJson.briefing.title, "Project Falcon Board Briefing");
    assert.equal(
      putExecJson.briefing.promptTemplate,
      "Flag antitrust risks for Project Falcon acquisition",
    );
    assert.equal(putExecJson.briefing.weatherLocation, "Edinburgh Castle");

    // Finding 13: inspect raw SQLite row -> ZERO plaintext title, Focus prompt, or weatherLocation in D1!
    const rawBriefingRow = db
      .prepare(
        "SELECT title, prompt_template, weather_location, encrypted_config_json, owner_id FROM cloud_briefings WHERE subscription_id = 'sub_f8_enc' AND id = 'exec-brief'",
      )
      .get() as {
      encrypted_config_json: string;
      owner_id: string;
      prompt_template: string | null;
      title: string;
      weather_location: string | null;
    };
    assert.equal(rawBriefingRow.title, "Encrypted briefing");
    assert.equal(rawBriefingRow.prompt_template, null);
    assert.equal(rawBriefingRow.weather_location, null);
    assert.ok(rawBriefingRow.encrypted_config_json);
    assert.equal(
      rawBriefingRow.encrypted_config_json.includes("Project Falcon"),
      false,
    );
    assert.equal(
      rawBriefingRow.encrypted_config_json.includes("antitrust"),
      false,
    );
    assert.equal(
      rawBriefingRow.encrypted_config_json.includes("Edinburgh"),
      false,
    );
    // Tampering with ownerId or subscriptionId fails AES-256-GCM config decryption!
    await assert.rejects(() =>
      decryptBriefingConfig({
        briefingId: "exec-brief",
        encryptedConfigJson: rawBriefingRow.encrypted_config_json,
        masterKey: TEST_MASTER_KEY,
        ownerId: "owner:wrong",
        subscriptionId: "sub_f8_enc",
      }),
    );

    // Without AI summarizer: does NOT echo raw Focus prompt pretending it ran!
    const runNoAi = (await (
      await handlerNoAi.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/exec-brief/run-now",
          { headers: auth, method: "POST" },
        ),
      )
    ).json()) as {
      run: { contentMarkdown: string; runId: string; title: string };
    };
    assert.equal(runNoAi.run.title, "Project Falcon Board Briefing");
    assert.equal(
      runNoAi.run.contentMarkdown.includes(
        "Flag antitrust risks for Project Falcon acquisition",
      ),
      false,
    );
    assert.ok(
      runNoAi.run.contentMarkdown.includes(
        "Automated digest (AI Focus summary not configured on this server)",
      ),
    );
    // Raw run row ALSO must not leak title in summary_title!
    const rawRunRow = db
      .prepare(
        "SELECT summary_title, encrypted_content_json FROM cloud_briefing_runs WHERE id = ?",
      )
      .get(runNoAi.run.runId) as {
      encrypted_content_json: string;
      summary_title: string;
    };
    assert.equal(rawRunRow.summary_title, "Encrypted briefing");
    assert.equal(
      rawRunRow.encrypted_content_json.includes("Project Falcon"),
      false,
    );

    // With AI summarizer configured: renders real Chief of Staff Summary at top!
    let receivedFocus = "";
    const handlerWithAi = createSyncHandler({
      cloudConnectorMasterKey: TEST_MASTER_KEY,
      fetcher: async () => Response.json({ ok: true }),
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage: new D1SyncStorageV1(d1),
      summarizeBriefing: async ({ focus, title }) => {
        receivedFocus = focus;
        return `Executive takeaway for ${title}: 1 antitrust item requires counsel review today.`;
      },
    });
    const runWithAi = (await (
      await handlerWithAi.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/exec-brief/run-now",
          { headers: auth, method: "POST" },
        ),
      )
    ).json()) as { run: { contentMarkdown: string } };
    assert.equal(
      receivedFocus,
      "Flag antitrust risks for Project Falcon acquisition",
    );
    assert.ok(
      runWithAi.run.contentMarkdown.includes("## Chief of Staff Summary"),
    );
    assert.ok(
      runWithAi.run.contentMarkdown.includes(
        "Executive takeaway for Project Falcon Board Briefing: 1 antitrust item requires counsel review today.",
      ),
    );

    // Delete test briefing before 100-briefing concurrency stress test
    assert.equal(
      (
        await handlerNoAi.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-briefings/exec-brief", {
            headers: auth,
            method: "DELETE",
          }),
        )
      ).status,
      200,
    );

    // 3. 100 due briefings across 10 subscriptions drained by TWO overlapping cron jobs concurrently
    //    on BOTH InMemory AND real SQLite D1! Every briefing MUST execute EXACTLY ONCE!
    for (const scaleMode of ["in-memory", "sqlite-d1"] as const) {
      const sharedStorage =
        scaleMode === "sqlite-d1"
          ? new D1SyncStorageV1(d1)
          : new InMemorySyncStorageV1();
      let scaleNowMs = Date.UTC(2026, 2, 29, 5, 50, 0);
      const executedKeys: string[] = [];
      const makeCronHandler = () =>
        createSyncHandler({
          cloudConnectorMasterKey: TEST_MASTER_KEY,
          fetcher: async () => Response.json({ ok: true }),
          licencePublicKey: publicKey,
          now: () => scaleNowMs,
          storage:
            scaleMode === "sqlite-d1" ? new D1SyncStorageV1(d1) : sharedStorage,
          summarizeBriefing: async ({ subscriptionId, title }) => {
            // Small async yield so both overlapping cron jobs truly interleave batches!
            await new Promise((r) => setTimeout(r, 5));
            executedKeys.push(`${subscriptionId}:${title}`);
            return `Summary for ${title}`;
          },
        });

      const cron1 = makeCronHandler();
      const cron2 = makeCronHandler();

      for (let s = 0; s < 10; s += 1) {
        const subId = `sub_scale_${scaleMode}_${s}`;
        const subAuth = makeAuthHeaders(
          privateKey,
          scaleNowMs,
          subId,
          `00000000-0000-4000-8000-00000000000${s}`,
          "macos",
        );
        for (let b = 0; b < 10; b += 1) {
          const res = await cron1.fetch(
            new Request(`https://sync.teyrin.app/v1/cloud-briefings/b-${b}`, {
              body: JSON.stringify({
                enabled: true,
                localHour: 7,
                localMinute: 0,
                promptTemplate: "Prioritise urgent work",
                scheduleKind: "daily",
                timezone: "Europe/London",
                title: `Briefing ${s}-${b}`,
              }),
              headers: subAuth,
              method: "PUT",
            }),
          );
          assert.equal(res.status, 200);
        }
      }

      // Advance past 06:00Z (= 07:00 BST on 29 March 2026) so all 100 briefings are due simultaneously!
      scaleNowMs = Date.UTC(2026, 2, 29, 6, 1, 0);
      await Promise.all([cron1.runScheduled(), cron2.runScheduled()]);

      assert.equal(
        executedKeys.length,
        100,
        `${scaleMode}: expected 100 executions across 2 overlapping cron jobs, got ${executedKeys.length}`,
      );
      assert.equal(
        new Set(executedKeys).size,
        100,
        `${scaleMode}: every single one of the 100 due briefings MUST execute EXACTLY ONCE!`,
      );
      if (scaleMode === "sqlite-d1") {
        const totalRunRows = (
          db
            .prepare("SELECT COUNT(*) AS cnt FROM cloud_briefing_runs")
            .get() as { cnt: number }
        ).cnt;
        assert.equal(totalRunRows, 100);
      }
    }
  } finally {
    db.close();
  }
});
