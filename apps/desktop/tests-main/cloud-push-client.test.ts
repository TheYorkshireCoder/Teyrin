import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { signLicence, verifyLicence } from "@teyrin/licensing";

import { deriveCloudOwnerId } from "../src/main/cloud-connector-promotion.js";
import {
  buildZeroContentPushBody,
  CloudPushWakeDeduplicator,
  MAX_CLOUD_PUSH_TIMEOUT_MS,
  sanitizeZeroContentTargetId,
  sendZeroContentMobilePush,
} from "../src/main/cloud-push-client.js";
import {
  CloudSyncRuntime,
  type CloudSyncDataBridgeV1,
  type CloudSyncPaidLicenceV1,
} from "../src/main/cloud-sync-runtime.js";

const SYNTHETIC_LICENCE = ["teyrin", "test", "licence", "push", "v1"].join("-");
const SYNC_URL = "https://sync.teyrin.app";

function makeFakeEncryption() {
  return {
    decryptString(value: Buffer): string {
      return Buffer.from(value.toString("utf8"), "base64").toString("utf8");
    },
    encryptString(value: string): Buffer {
      return Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8");
    },
  };
}

function makeEmptyBridge(): CloudSyncDataBridgeV1 {
  return {
    applyConversation: (record) => ({
      action: "unchanged",
      conversationId: record.id,
    }),
    applyProject: (record) => ({ changed: false, localProjectId: record.id }),
    applySkill: async () => ({ changed: false }),
    exportConversations: () => [],
    exportProjects: () => [],
    exportSkills: async () => [],
  };
}

function makeMinimalSyncServer(publicKey: KeyObject) {
  const pushRequests: {
    readonly auth: string | null;
    readonly body: Record<string, unknown>;
    readonly method: string;
    readonly ownerId: string | null;
    readonly platform: string | null;
    readonly url: string;
  }[] = [];
  let failPush = false;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization");
    const token = (auth ?? "").replace(/^Bearer\s+/u, "");
    const licence = verifyLicence(token, publicKey);
    if (!licence) {
      return Response.json({ error: "invalid_licence" }, { status: 401 });
    }

    if (init?.method === "POST" && url.pathname === "/v1/push/notify") {
      const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
      pushRequests.push({
        auth,
        body: parsed,
        method: init.method,
        ownerId: headers.get("X-Teyrin-Owner-Id"),
        platform: headers.get("X-Teyrin-Platform"),
        url: url.href,
      });
      if (failPush) {
        throw new Error("Simulated offline network failure");
      }
      return Response.json({
        configured: true,
        failed: 0,
        ok: true,
        sent: 1,
        skippedQuietHours: 0,
      });
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/push") {
      const parsed = JSON.parse(String(init.body)) as {
        readonly envelopes: readonly unknown[];
      };
      return Response.json({
        accepted: parsed.envelopes.length,
        cursor: 1,
      });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/pull") {
      return Response.json({ envelopes: [], nextCursor: 1 });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/snapshots") {
      return Response.json({ snapshots: [] });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    fetcher,
    pushRequests,
    setFailPush: (next: boolean) => {
      failPush = next;
    },
  };
}

test("buildZeroContentPushBody strictly sends ONLY { kind, targetId? } and strips secret or text payloads", () => {
  assert.deepEqual(buildZeroContentPushBody("approval_needed", "appr_42"), {
    kind: "approval_needed",
    targetId: "appr_42",
  });
  assert.deepEqual(buildZeroContentPushBody("task_finished", "run-99"), {
    kind: "task_finished",
    targetId: "run-99",
  });
  assert.deepEqual(buildZeroContentPushBody("task_finished"), {
    kind: "task_finished",
  });

  // Natural-language prompts, diffs, file paths with spaces, or secrets must NEVER pass through targetId.
  assert.equal(
    sanitizeZeroContentTargetId("Please approve rm -rf /tmp/file"),
    undefined,
  );
  const secretLike = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
  assert.equal(sanitizeZeroContentTargetId(secretLike), undefined);
  assert.deepEqual(buildZeroContentPushBody("approval_needed", secretLike), {
    kind: "approval_needed",
  });

  // Unsupported kind throws cleanly.
  assert.throws(
    () => buildZeroContentPushBody("custom_alert" as never, "id_1"),
    /Unsupported mobile push kind/u,
  );
});

test("sendZeroContentMobilePush posts strictly zero-content JSON with Bearer auth, enforces <=3s timeout, and fails silently", async () => {
  const captured: {
    readonly auth: string | null;
    readonly body: Record<string, unknown>;
    readonly method: string;
    readonly ownerId: string | null;
    readonly platform: string | null;
    readonly url: string;
  }[] = [];
  const testOwnerId = deriveCloudOwnerId("push-owner-seed-1");

  const okFetcher: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    captured.push({
      auth: headers.get("Authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      method: init?.method ?? "GET",
      ownerId: headers.get("X-Teyrin-Owner-Id"),
      platform: headers.get("X-Teyrin-Platform"),
      url: String(input),
    });
    return Response.json({
      configured: true,
      failed: 0,
      ok: true,
      sent: 2,
      skippedQuietHours: 0,
    });
  };

  // Even if caller passes extra unexpected properties via cast, ONLY { kind, targetId } leaves the device.
  const maliciousPayload = {
    body: "Secret email snippet",
    diff: "+ secret line",
    fetcher: okFetcher,
    fileName: "passwords.txt",
    kind: "approval_needed" as const,
    licenceToken: SYNTHETIC_LICENCE,
    ownerId: testOwnerId,
    platform: "macos" as const,
    prompt: "Transfer £10,000",
    serviceUrl: SYNC_URL,
    targetId: "appr_77",
    title: "Custom Title",
  };
  const res = await sendZeroContentMobilePush(maliciousPayload);
  assert.equal(res.ok, true);
  assert.equal(res.sent, 2);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.url, `${SYNC_URL}/v1/push/notify`);
  assert.equal(captured[0]?.method, "POST");
  assert.equal(captured[0]?.auth, `Bearer ${SYNTHETIC_LICENCE}`);
  assert.equal(captured[0]?.ownerId, testOwnerId);
  assert.equal(captured[0]?.platform, "macos");
  assert.deepEqual(Object.keys(captured[0]?.body ?? {}).sort(), [
    "kind",
    "targetId",
  ]);
  assert.deepEqual(captured[0]?.body, {
    kind: "approval_needed",
    targetId: "appr_77",
  });

  // Non-HTTPS URL is skipped safely without hitting network.
  let networkHit = false;
  const insecureRes = await sendZeroContentMobilePush({
    fetcher: async () => {
      networkHit = true;
      return Response.json({ ok: true });
    },
    kind: "task_finished",
    licenceToken: SYNTHETIC_LICENCE,
    serviceUrl: "http://sync.teyrin.app",
    targetId: "run_1",
  });
  assert.equal(insecureRes.ok, false);
  assert.equal(insecureRes.skipped, true);
  assert.equal(networkHit, false);

  // HTTP 500 and network exceptions NEVER throw.
  const errRes = await sendZeroContentMobilePush({
    fetcher: async () =>
      Response.json({ error: "server_error" }, { status: 500 }),
    kind: "task_finished",
    licenceToken: SYNTHETIC_LICENCE,
    serviceUrl: SYNC_URL,
    targetId: "run_2",
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, "http_500");

  const netRes = await sendZeroContentMobilePush({
    fetcher: async () => {
      throw new Error("ECONNREFUSED");
    },
    kind: "task_finished",
    licenceToken: SYNTHETIC_LICENCE,
    serviceUrl: SYNC_URL,
    targetId: "run_3",
  });
  assert.equal(netRes.ok, false);
  assert.equal(netRes.reason, "network_error");

  // Timeout aborts hanging request cleanly without throwing.
  assert.equal(MAX_CLOUD_PUSH_TIMEOUT_MS, 3_000);
  const startedAt = Date.now();
  const timeoutRes = await sendZeroContentMobilePush({
    fetcher: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
    kind: "approval_needed",
    licenceToken: SYNTHETIC_LICENCE,
    serviceUrl: SYNC_URL,
    targetId: "appr_slow",
    timeoutMs: 120,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, "timeout");
  assert.ok(elapsedMs < 2_000, `Expected fast abort, took ${elapsedMs}ms`);
});

test("CloudPushWakeDeduplicator suppresses duplicate (kind, targetId) pings", () => {
  const dedup = new CloudPushWakeDeduplicator(16);
  assert.equal(dedup.claim("approval_needed", "appr_1"), true);
  assert.equal(dedup.claim("approval_needed", "appr_1"), false);
  // Different kind for same ID is still allowed (e.g. merge approval -> task finished).
  assert.equal(dedup.claim("task_finished", "appr_1"), true);
  assert.equal(dedup.claim("task_finished", "appr_1"), false);
  // Missing targetId is never suppressed.
  assert.equal(dedup.claim("task_finished"), true);
  assert.equal(dedup.claim("task_finished"), true);
});

test("CloudSyncRuntime.notifyMobileWake respects Cloud Sync enabled state, opt-out toggle, deduplication, and silent failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-push-wake-test-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const server = makeMinimalSyncServer(publicKey);
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111111",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111111",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_push_test",
          v: 1,
        },
        privateKey,
      ),
    };
    const file = join(dir, "cloud-sync.enc");
    const makeRuntime = () =>
      CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: makeEmptyBridge(),
        deviceName: "Office Mac",
        encryption: makeFakeEncryption(),
        fetcher: server.fetcher,
        file,
        getPaidLicence: async () => licence,
        now: () => nowMs,
        platform: "macos",
      });

    const runtime = await makeRuntime();

    // 1. Before Cloud Sync is turned on: zero network requests.
    const disabledRes = await runtime.notifyMobileWake(
      "approval_needed",
      "appr_before_setup",
    );
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.skipped, true);
    assert.equal(server.pushRequests.length, 0);

    // 2. Enable Cloud Sync: phoneWakeAlerts defaults to ON.
    const setup = await runtime.setupNewVault();
    assert.equal(setup.status.phoneWakeAlerts, true);

    const wake1 = await runtime.notifyMobileWake("approval_needed", "appr_100");
    assert.equal(wake1.ok, true);
    assert.equal(server.pushRequests.length, 1);
    assert.equal(
      server.pushRequests[0]?.ownerId,
      deriveCloudOwnerId(setup.recoveryKey),
    );
    assert.equal(server.pushRequests[0]?.platform, "macos");
    assert.deepEqual(server.pushRequests[0]?.body, {
      kind: "approval_needed",
      targetId: "appr_100",
    });

    // Duplicate ping for the same approvalId is suppressed cleanly.
    const wake1Dup = await runtime.notifyMobileWake(
      "approval_needed",
      "appr_100",
    );
    assert.equal(wake1Dup.skipped, true);
    assert.equal(server.pushRequests.length, 1);

    // Orchestrate / Chief of Staff completion sends task_finished.
    const wake2 = await runtime.notifyMobileWake("task_finished", "run_200");
    assert.equal(wake2.ok, true);
    assert.equal(server.pushRequests.length, 2);
    assert.deepEqual(server.pushRequests[1]?.body, {
      kind: "task_finished",
      targetId: "run_200",
    });

    // 3. Opt out in Settings -> persisted across restarts -> zero further pushes.
    const optedOutStatus = await runtime.setPhoneWakeAlerts(false);
    assert.equal(optedOutStatus.phoneWakeAlerts, false);

    const reloaded = await makeRuntime();
    assert.equal((await reloaded.status()).phoneWakeAlerts, false);
    const suppressed = await reloaded.notifyMobileWake(
      "approval_needed",
      "appr_300",
    );
    assert.equal(suppressed.ok, false);
    assert.equal(suppressed.reason, "phone_wake_disabled");
    assert.equal(server.pushRequests.length, 2);

    // 4. Opt back in + simulate network failure -> fails silently without throwing.
    await reloaded.setPhoneWakeAlerts(true);
    server.setFailPush(true);
    const offlineWake = await reloaded.notifyMobileWake(
      "task_finished",
      "run_offline",
    );
    assert.equal(offlineWake.ok, false);
    assert.equal(offlineWake.reason, "network_error");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
